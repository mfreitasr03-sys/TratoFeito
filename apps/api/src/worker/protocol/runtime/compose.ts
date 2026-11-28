import type pg from 'pg';
import type { Clock } from '../../../shared/clock.js';
import { OrphanRegistry } from '../channels.js';
import { Containment } from '../contention.js';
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
  /** Passo fora do protocolo da manutenção (as agendas), até a unidade `schedules_enqueue` (PR 3, G3). */
  readonly maintenance?: () => Promise<unknown>;
  /** Início da janela de boot (padrão: o instante da composição). */
  readonly bootAt?: number;
  readonly pollMs?: number;
  /** MI e MJ em ms (padrão 30 s e 5 s). */
  readonly maintenanceIntervalMs?: number;
  readonly maintenanceJitterMs?: number;
  readonly maintenanceRandom?: () => number;
  readonly envelopeFactory?: (deps: EnvelopeDeps) => UnitEnvelope;
  readonly sweepFactory?: (deps: SweepDeps) => OrphanSweep;
  readonly controllerFactory?: (deps: PauseControllerDeps) => PauseController;
}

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
      pollMs: d.pollMs,
    };
    this.loop = new JobLoop(this.loopDeps);
    this.maintenanceDeps = {
      ...this.unitDeps,
      permit: { gateOpen: () => this.gate.isOpen() },
      recovery: new RecoveryState(),
      schedules: d.maintenance,
      intervalMs: d.maintenanceIntervalMs,
      jitterMs: d.maintenanceJitterMs,
      random: d.maintenanceRandom,
    };
    this.maintenance = new MaintenanceLoop(this.maintenanceDeps);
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
   * Encerramento mínimo do PR 2c (adendo do PR 2c, §4; SA §9, SIGTERM, passos 1, 3 e 8 na forma do PR 2c):
   * 1. para de reivindicar; o passo em curso termina — claim confirmado sem batimento inicial confirmado → devolução
   *    graceful de uma execução; `COMMIT` desconhecido do claim → liberação de uma execução, sem adiada;
   * 2. handler em curso: esperado com o heartbeat ativo; revogação com uma execução;
   * 3. liberação adiada pendente: uma execução agora; tarefa graceful em curso: esperada;
   * 4. sonda e varredura param; as contenções em curso são esperadas; a conexão dedicada é fechada.
   * O laço de manutenção para junto com o de claims (nenhum ciclo novo; o ciclo em curso é esperado). A ordem fixa do
   * SIGTERM do PR 3 (SA §9) é da etapa G4.
   * O teto de tempo e o código de saída são do processo (`WorkerProcess`). Não aborta `ctx.signal` nem tem o timer em
   * duas fases (PR 3, D-3).
   */
  async drain(): Promise<void> {
    this.stopping = true;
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
