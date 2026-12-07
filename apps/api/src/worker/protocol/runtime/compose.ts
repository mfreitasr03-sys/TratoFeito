import type pg from 'pg';
import type { Clock } from '../../../shared/clock.js';
import { OrphanRegistry, type ChannelId, type OrphanIdentity } from '../channels.js';
import { Containment } from '../contention.js';
import { sendCancelRequest } from '../dedicated-client.js';
import { runInProtocolContext } from '../context.js';
import { HeartbeatConnection } from '../dedicated-client.js';
import { createEnvelope, type EnvelopeDeps, type UnitEnvelope } from '../envelope.js';
import type { ProtocolEvents } from '../events.js';
import { WorkGate } from '../gate.js';
import type { InitDiagnostics } from '../init-query.js';
import type { DerivedParams } from '../params.js';
import { PauseController, type PauseControllerDeps } from '../pause-controller.js';
import { PauseProbe } from '../probe.js';
import type { ProtocolConnectionConfig } from '../protocol-pool.js';
import { OrphanSweep, type SweepDeps } from '../sweep.js';
import { logSyncConfig, readSyncConfig } from '../sync-config.js';
import { ClaimOpenStreak } from '../units/claim.js';
import { DeferredReleaseSlot } from '../units/claim-release.js';
import type { UnitDeps } from '../units/common.js';
import { GracefulSlot } from '../units/prestart-graceful.js';
import { RecoveryState } from '../units/recovery.js';
import { ChainedHeartbeat } from './heartbeat-timer.js';
import type { HandlerLookup } from './job-cycle.js';
import { JobLoop, type LoopDeps } from './loop.js';
import { MaintenanceLoop, type MaintenanceDeps } from './maintenance-loop.js';

/**
 * Composição do runtime do protocolo (PR 2c-2, F3): liga o laço de posse aos mecanismos do processo —
 * conjunto de órfãos, envoltório, contenção, portão de trabalho novo (janela de boot QT + varredura), varredura,
 * controlador da pausa, sonda, conexão dedicada e heartbeat encadeado (SYSTEM_ARCHITECTURE §3.4 e §9).
 *
 * - **Boot em pausa** (SA §9, passos 4–6): `start()` abre a pausa `boot`, inicia a varredura (portão fechado durante a
 *   janela de QT e até uma varredura com sucesso, iniciada depois da janela, sem órfão) e o laço; o primeiro claim só
 *   acontece depois da saída da pausa, que exige uma sonda (a) com a geração vigente.
 * - **Claim** só com `controller.claimAllowed()` (fora da pausa e com o portão aberto); **recuperação** só com o portão
 *   aberto, no laço de manutenção próprio (PR 3; MI ± MJ, canal `maintenance`); **sonda** só com o portão aberto (o
 *   controlador agenda a cada HB, dobrando até TTL).
 * - **Entradas na pausa:** grupos 2 e 4 da abertura e `COMMIT` desconhecido (envoltório → `controller.enter`); três
 *   falhas do grupo 3 seguidas na abertura do claim (`ClaimOpenStreak`).
 * - **L15 no início de cada pausa:** `synchronous_commit` e a réplica síncrona registrados (`worker.sync_config`, fase
 *   `pause_start`), só como registro: nunca encerra o processo nem muda `<sc>` (a verificação com saída é a do boot, F4).
 * - Com o portão fechado, o trabalho já começado continua (heartbeat e revogações não passam pelo portão), sempre sujeito
 *   à regra do canal.
 *
 * O pool, a configuração das conexões, os parâmetros, o `<id>`, o autoteste e a ordem do boot vêm de fora (F4). As
 * fábricas são injetáveis só para os testes usarem o módulo interno (S8); em produção valem as classes públicas.
 */
export interface ProtocolRuntimeDeps {
  /** Pool do protocolo (`createProtocolPool`). */
  readonly pool: pg.Pool;
  readonly config: ProtocolConnectionConfig;
  readonly params: DerivedParams;
  readonly workerId: string;
  readonly diag: InitDiagnostics;
  readonly events: ProtocolEvents;
  readonly clock: Clock;
  /** Resultado do autoteste do boot (a ausência de linha só confirma o término de um órfão depois dele). */
  autotestPassed(): boolean;
  readonly handlers: HandlerLookup;
  /** Início da janela de boot (padrão: o instante da composição). */
  readonly bootAt?: number;
  readonly pollMs?: number;
  /** MI e MJ em ms (padrão 30 s e 5 s). */
  readonly maintenanceIntervalMs?: number;
  readonly maintenanceJitterMs?: number;
  readonly maintenanceRandom?: () => number;
  /** SG em ms: espera do handler no SIGTERM (padrão 40 s; R-SG). */
  readonly shutdownGraceMs?: number;
  /** BT em ms: prazo total de cada TX2 (PR 4, H4; do ambiente, `BATCH_TX_MAX_SECONDS`). Ausente: 45 s. */
  readonly batchTxMaxMs?: number;
  readonly envelopeFactory?: (deps: EnvelopeDeps) => UnitEnvelope;
  readonly sweepFactory?: (deps: SweepDeps) => OrphanSweep;
  readonly controllerFactory?: (deps: PauseControllerDeps) => PauseController;
}

/** Estado da entrega de um CancelRequest da fase de cancelamento do timer (lido em T). */
export interface CancelDelivery {
  readonly channel: ChannelId;
  readonly pid: number;
  readonly bs: string;
  readonly delivery: 'pending' | 'confirmed' | 'not_confirmed';
}

/** SG padrão (`SHUTDOWN_GRACE_SECONDS` = 40; DEPLOYMENT). */
export const DEFAULT_SHUTDOWN_GRACE_MS = 40_000;

/**
 * Prontidão do worker (PR 3, G6; contrato em API_DOCUMENTATION, "Health do worker"). Motivos fixos, em ordem de
 * prioridade: `shutting_down` (encerramento começou), `gate_closed` (portão de trabalho novo fechado), `db_unknown`
 * (nenhuma unidade tocou o banco ainda) e `db_unavailable` (a última unidade falhou).
 */
export type ReadinessReason = 'starting' | 'shutting_down' | 'gate_closed' | 'db_unknown' | 'db_unavailable';
export type Readiness = { readonly ready: true } | { readonly ready: false; readonly reason: ReadinessReason };

export class ProtocolRuntime {
  readonly orphans: OrphanRegistry;
  readonly envelope: UnitEnvelope;
  readonly containment: Containment;
  readonly gate: WorkGate;
  readonly sweep: OrphanSweep;
  readonly controller: PauseController;
  readonly probe: PauseProbe;
  readonly heartbeat: HeartbeatConnection;
  readonly unitDeps: UnitDeps;
  readonly loopDeps: LoopDeps;
  readonly loop: JobLoop;
  readonly maintenanceDeps: MaintenanceDeps;
  readonly maintenance: MaintenanceLoop;
  private started = false;
  private stopping = false;
  /** Abortado no passo 2 do SIGTERM: o ciclo do job aborta `ctx.signal` e espera o handler por até SG. */
  private readonly shutdownAc = new AbortController();

  constructor(private readonly d: ProtocolRuntimeDeps) {
    const { params, events, clock } = d;
    this.orphans = new OrphanRegistry(clock.time, events);
    this.containment = new Containment({ config: d.config, params, orphans: this.orphans, events, diag: d.diag, autotestPassed: () => d.autotestPassed(), timers: clock.timers });
    const envDeps: EnvelopeDeps = {
      pool: d.pool, orphans: this.orphans, events, clock, workerId: d.workerId,
      onPauseEntry: (reason) => this.controller.enter(reason),
      contain: (s) => { void this.containment.start(s); },
    };
    this.envelope = (d.envelopeFactory ?? createEnvelope)(envDeps);
    this.gate = new WorkGate(clock.time, d.bootAt ?? clock.time.now(), params.queryTimeoutMs, this.orphans);
    const sweepDeps: SweepDeps = { config: d.config, params, orphans: this.orphans, gate: this.gate, events, diag: d.diag, clock, autotestPassed: () => d.autotestPassed() };
    this.sweep = d.sweepFactory ? d.sweepFactory(sweepDeps) : new OrphanSweep(sweepDeps);
    const ctlDeps: PauseControllerDeps = { clock, gate: this.gate, orphans: this.orphans, events, params, onPauseStart: () => this.logPauseStart() };
    this.controller = d.controllerFactory ? d.controllerFactory(ctlDeps) : new PauseController(ctlDeps);
    this.probe = new PauseProbe({ envelope: this.envelope, controller: this.controller, params, workerId: d.workerId });
    this.heartbeat = new HeartbeatConnection(d.config, params.heartbeatQueryTimeoutMs, params.lockTimeoutMs, d.diag, events);
    this.unitDeps = { envelope: this.envelope, params, events, clock, orphans: this.orphans };
    this.loopDeps = {
      ...this.unitDeps,
      workerId: d.workerId,
      heartbeat: this.heartbeat,
      handlers: d.handlers,
      graceful: new GracefulSlot(this.unitDeps),
      deferred: new DeferredReleaseSlot(this.unitDeps),
      streak: new ClaimOpenStreak(this.controller),
      driver: new ChainedHeartbeat({ ...this.unitDeps, heartbeat: this.heartbeat }),
      permit: { claimAllowed: () => this.controller.claimAllowed() },
      stopping: () => this.stopping,
      shutdown: { signal: this.shutdownAc.signal, graceMs: d.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS },
      pollMs: d.pollMs,
      batchTxMaxMs: d.batchTxMaxMs,
    };
    this.loop = new JobLoop(this.loopDeps);
    this.maintenanceDeps = {
      ...this.unitDeps,
      permit: { gateOpen: () => this.gate.isOpen() },
      recovery: new RecoveryState(),
      intervalMs: d.maintenanceIntervalMs,
      jitterMs: d.maintenanceJitterMs,
      random: d.maintenanceRandom,
    };
    this.maintenance = new MaintenanceLoop(this.maintenanceDeps);
  }

  /** Prontidão (G6): não encerrando, portão aberto e último desfecho de unidade com sucesso (G6-A(i), G6-D). */
  readiness(): Readiness {
    if (this.stopping) return { ready: false, reason: 'shutting_down' };
    if (!this.gate.isOpen()) return { ready: false, reason: 'gate_closed' };
    const db = this.envelope.dbStatus();
    if (db === 'unknown') return { ready: false, reason: 'db_unknown' };
    if (db === 'failed') return { ready: false, reason: 'db_unavailable' };
    return { ready: true };
  }

  /** Boot em pausa (passos 4–6 da SA §9): pausa `boot` com a sonda, varredura, laço de claims e laço de manutenção. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.controller.start(() => this.probe.runOnce().then(() => undefined));
    this.sweep.start();
    this.loop.start();
    this.maintenance.start();
  }

  /** Para os laços (espera os passos em curso), a sonda, a varredura e a liberação adiada pendente; fecha a dedicada. */
  async stop(): Promise<void> {
    await Promise.all([this.loop.stop(), this.maintenance.stop()]);
    this.controller.stop();
    this.sweep.stop();
    this.loopDeps.deferred.cancel();
    this.heartbeat.close();
  }

  /**
   * Encerramento (SA §9, SIGTERM, ordem fixa; PR 3, G4; o passo 5, TX-F, é do PR 4):
   * 1. para de reivindicar (o laço de claims e o de manutenção não iniciam passo novo; o passo da manutenção já em
 *    execução termina e os seguintes do ciclo não começam, G7/P2-1); claim em voo: confirmado sem
   *    batimento inicial confirmado → devolução graceful de uma execução; `COMMIT` desconhecido → liberação de uma
   *    execução, sem adiada;
   * 2. aborta `ctx.signal` do handler em curso;
   * 3.–4. o heartbeat do job continua enquanto o handler é esperado, por até SG;
   * 6.–7. o ciclo do job para o heartbeat, espera o batimento em voo e faz uma única escrita final: conclusão (handler
   *    retornou) ou liberação graceful com `attempts − 1` (handler interrompido) — `runJobCycle`;
   * 8. liberação adiada pendente: uma execução agora; tarefa graceful em curso: esperada; sonda e varredura param; as
   *    contenções em curso são esperadas; a conexão dedicada é fechada. O código de saída é do `WorkerProcess`.
   * O prazo total do processo é o timer em duas fases do `WorkerProcess` (G5; substitui o teto de 20 s do PR 2c).
   */
  async drain(): Promise<void> {
    this.stopping = true; // passo 1
    this.shutdownAc.abort(); // passo 2 (o ciclo do job em curso reage pelo `shutdown.signal`)
    await Promise.all([this.loop.stop(), this.maintenance.stop()]);
    try {
      await this.loopDeps.deferred.runNow();
      await this.loopDeps.graceful.inflight;
    } catch (e) {
      this.d.events('worker.shutdown_unit_error', 'error', { error: (e as Error)?.name ?? 'erro' });
    }
    this.controller.stop();
    this.sweep.stop();
    await this.settleContainment();
    this.heartbeat.close();
  }

  /**
   * `COMMIT` pendentes para a fase de cancelamento do timer (SA §9, v3.6.13): os em voo no envoltório e os do conjunto
   * de órfãos, sem repetir a mesma sessão.
   */
  pendingCommits(): { channel: ChannelId; identity: OrphanIdentity }[] {
    const out = new Map<string, { channel: ChannelId; identity: OrphanIdentity }>();
    for (const c of [...this.envelope.commitsInFlight(), ...this.orphans.suspects()]) out.set(`${c.identity.pid}|${c.identity.bs}`, c);
    return [...out.values()];
  }

  /**
   * Fase de cancelamento do timer (SA §9, v3.6.13, fase 1): envia o CancelRequest de cada `COMMIT` pendente e acompanha
   * a confirmação de entrega (callback de escrita e fechamento da conexão de cancelamento pelo servidor) por até
   * `timeoutMs`. Quem chama não espera: o estado de cada entrega é lido em T.
   */
  startCancelPhase(timeoutMs: number): CancelDelivery[] {
    return this.pendingCommits().map((c) => {
      const d: { channel: ChannelId; pid: number; bs: string; delivery: CancelDelivery['delivery'] } = { channel: c.channel, pid: c.identity.pid, bs: c.identity.bs, delivery: 'pending' };
      void sendCancelRequest(this.d.config, c.identity.processID, c.identity.secretKey, timeoutMs).then((ok) => { d.delivery = ok ? 'confirmed' : 'not_confirmed'; });
      return d;
    });
  }

  /**
   * F-15 (PR 3, G5): encerramento real das conexões do protocolo, sem esperar nada: as emprestadas às unidades em curso
   * (envoltório), as suspeitas mantidas pelas contenções e a dedicada do heartbeat. Não toca o pool da aplicação
   * (`db/pool.ts`), que fecha com o fim do processo.
   */
  destroyConnections(): { loans: number; suspects: number } {
    const loans = this.envelope.destroyInflight();
    const suspects = this.containment.destroyHeld();
    this.heartbeat.close();
    return { loans, suspects };
  }

  /** Espera as contenções em curso (cada uma termina em B_c; o teto do processo limita o total). */
  async settleContainment(): Promise<void> {
    while (this.containment.running.size > 0) await Promise.allSettled([...this.containment.running]);
  }

  /** L15 no início da pausa: só registro, em autocommit pelo pool do protocolo; uma falha de leitura também é só registro. */
  private logPauseStart(): void {
    void runInProtocolContext({ kind: 'machinery', activity: 'sync_config' }, () => readSyncConfig(this.d.pool, this.d.params.lockTimeoutMs))
      .then((c) => logSyncConfig(c, 'pause_start', this.d.events))
      .catch((e: unknown) => { this.d.events('worker.sync_config_unreadable', 'warn', { phase: 'pause_start', error: (e as Error)?.name ?? 'erro' }); });
  }
}
