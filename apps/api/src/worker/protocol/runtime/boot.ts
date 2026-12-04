import type pg from 'pg';
import type { Clock, TimerHandle } from '../../../shared/clock.js';
import { checkParity } from '../../parity.js';
import { appNameOf, COLLISION_QUERY_TIMEOUT_MS, COLLISION_SQL, generateWorkerId, selectWorkerId } from '../app-id.js';
import { runAutotest } from '../autotest.js';
import { runInProtocolContext } from '../context.js';
import { PRODUCTION_GROUP1, PRODUCTION_GROUP2, PRODUCTION_SQLSTATE_LISTS, type EnvelopeDeps, type UnitEnvelope } from '../envelope.js';
import type { ProtocolEvents } from '../events.js';
import { InitDiagnostics, runInitQuery } from '../init-query.js';
import { deriveParams, ProtocolConfigViolation, type DerivedParams, type ProtocolParams } from '../params.js';
import { buildProtocolConnectionConfig, createProtocolPool, type ProtocolConnectionConfig } from '../protocol-pool.js';
import type { OrphanSweep, SweepDeps } from '../sweep.js';
import { logSyncConfig, readSyncConfig, syncCommitAccepted, type SyncConfig } from '../sync-config.js';
import { ProtocolRuntime, type CancelDelivery, type Readiness } from './compose.js';
import type { HandlerLookup } from './job-cycle.js';

/**
 * Boot e encerramento do processo do worker S0.2 (PR 2c-2, F4; SYSTEM_ARCHITECTURE §9, "Boot do worker" e "SIGTERM";
 * adendo do PR 2c, §4; decisões B-4, B-6, D-3 e D-F0-2).
 *
 * **Antes deste módulo** (no ponto de entrada, fora do protocolo): `pool.on('error')` do `db/pool.ts`, a verificação do
 * prefixo reservado (TID1, primeira operação de banco do processo) e a validação das regras do PR 2 pelo ambiente (TP3).
 *
 * **Boot** (`bootWorker`), em ordem; qualquer falha → `BootFailure` (saída 1 no ponto de entrada), sem escrita:
 * 1. sorteio do `<id>` e configuração do pool do protocolo (sem `connectionString`); pool com a consulta de
 *    inicialização (identidade, `pg_is_in_recovery()`, `track_activities`, role e `idle_session_timeout`) em cada conexão;
 * 2. consulta de colisão do `application_name` (até 3 sorteios, depois saída 1);
 * 3. `synchronous_commit` (L15 no boot; B-6: logo depois de o pool existir e antes de qualquer escrita): fora de
 *    `on`/`remote_apply` → saída 1; sem réplica síncrona → aviso; sem `pg_read_all_stats` → "réplica não verificável";
 * 4. paridade de `search_path` e `session_user` com o `db/pool.ts` e autoteste do predicado (19 s por tentativa);
 * 5. registro dos handlers e das agendas (B-4: só depois da identidade);
 * 6. runtime composto: varredura e janela de boot de QT, início em pausa, primeiro claim só depois de uma sonda (a)
 *    com a geração vigente; `worker.boot` com `<id>`, hostname, pid, tamanhos das listas (0 e 0) e identidade (`===`)
 *    das listas do envoltório com as constantes de produção (TSQ1).
 *
 * **Encerramento** (`WorkerProcess.shutdown`, SIGTERM/SIGINT ou L16): `ProtocolRuntime.drain` (ordem fixa da SA §9),
 * depois o pool do protocolo, as contenções restantes e o `db/pool.ts`; sai com 0, ou com 1 se pedido (L16) ou se o
 * conjunto de órfãos não estiver vazio. **Timer de prazo total em duas fases** (PR 3, G5; substitui o teto de 20 s do
 * PR 2c, D-F0-2): T = SG + LT + HBQ + LT desde o pedido; em T − CA, CancelRequest de cada `COMMIT` pendente, com a
 * confirmação de entrega acompanhada até T; em T, `worker.orphan_unresolved` com o estado da entrega, encerramento real
 * das conexões do protocolo (F-15) e saída com 1, sem esperar `pool.end()` nem a operação em andamento.
 *
 * **L16:** conjunto de órfãos não vazio por mais que TTL + G → `worker.orphan_unresolved` e o encerramento acima, com 1.
 */
/** SG padrão em segundos (`SHUTDOWN_GRACE_SECONDS`; DEPLOYMENT). */
export const DEFAULT_SHUTDOWN_GRACE_SECONDS = 40;
export const UNRESOLVED_CHECK_EVERY_MS = 1000;

export class BootFailure extends Error {
  constructor(readonly step: string, readonly cause: unknown) {
    super(`boot do worker falhou no passo ${step}: ${(cause as Error)?.name ?? 'erro'}`);
    this.name = 'BootFailure';
  }
}

export interface BootDeps {
  /** Parâmetros do PR 2 já validados pelo ambiente (fora do protocolo); `<sc>` vem do servidor (passo 3). */
  readonly params: Omit<ProtocolParams, 'syncCommit'>;
  readonly databaseUrl: string;
  /** Só `PGOPTIONS` é lido (como o `pg`); o protocolo não lê o ambiente. */
  readonly connectionEnv: NodeJS.ProcessEnv;
  /** Pool de `db/pool.ts` (paridade e fechamento); o protocolo não o importa. */
  readonly appPool: pg.Pool;
  readonly events: ProtocolEvents;
  readonly clock: Clock;
  readonly host: { readonly hostname: string; readonly pid: number };
  readonly handlers: HandlerLookup;
  /** Registro dos handlers e das agendas (B-4). */
  registerJobs(): Promise<void>;
  /** MI e MJ do laço de manutenção, em ms (PR 3; do ambiente, R-MI e R-MJ). Ausente: 30 s e 5 s. */
  readonly maintenanceSchedule?: { readonly intervalMs: number; readonly jitterMs: number };
  /** SG (s): espera do handler no SIGTERM (PR 3; do ambiente, R-SG). Ausente: 40 s. */
  readonly shutdownGraceSeconds?: number;
  /** BT (s): prazo total de cada TX2 (PR 4, H4; do ambiente, `BATCH_TX_MAX_SECONDS`, R-BT). Ausente: 45 s. */
  readonly batchTxMaxSeconds?: number;
  /** Saída do processo (`process.exit` no ponto de entrada). */
  exit(code: number): void;
  /** Pontos só de teste (sorteio, leitura do servidor, fábricas internas e prazos); vazio em produção. */
  readonly seams?: BootSeams;
}

export interface BootSeams {
  readonly generateId?: () => string;
  readonly readSync?: (pool: pg.Pool, timeoutMs: number) => Promise<SyncConfig>;
  readonly envelopeFactory?: (deps: EnvelopeDeps) => UnitEnvelope;
  readonly sweepFactory?: (deps: SweepDeps) => OrphanSweep;
  readonly pollMs?: number;
  /** MI em ms, com jitter 0 (só testes; em produção, MI ± MJ de `maintenanceSchedule`). */
  readonly maintenanceEveryMs?: number;
  /** T em ms (só testes; em produção, `shutdownDeadlineMs`). */
  readonly deadlineMs?: number;
}

interface Attempt { readonly workerId: string; readonly config: ProtocolConnectionConfig; readonly pool: pg.Pool }

/** Executa o boot; resolve com o processo já iniciado (laço, sonda e varredura) ou lança `BootFailure`. */
export async function bootWorker(d: BootDeps): Promise<WorkerProcess> {
  const { events } = d;
  const diag = new InitDiagnostics(d.clock.time, events);
  const provisional = deriveParams({ ...d.params, syncCommit: 'on' }); // CA, LT e QT não dependem de `<sc>`
  const attempts: Attempt[] = [];
  let step = 'id';
  let sync: SyncConfig | undefined;
  const fail = async (e: unknown): Promise<never> => {
    await Promise.all(attempts.map((a) => endPool(a.pool)));
    const f = e instanceof BootFailure ? e : new BootFailure(step, e);
    events('worker.boot_failed', 'error', { step: f.step, error: (f.cause as Error)?.name ?? 'erro', code: (f.cause as { code?: string })?.code ?? null });
    throw f;
  };
  try {
    const gen = d.seams?.generateId ?? (() => generateWorkerId());
    const current = (): Attempt => attempts[attempts.length - 1];
    const workerId = await selectWorkerId({
      events,
      generate: () => {
        step = 'pool';
        const id = gen();
        const app = appNameOf(id);
        const config = buildProtocolConnectionConfig(d.databaseUrl, app, d.connectionEnv, events);
        const pool = createProtocolPool(config, provisional, {
          onConnect: async (c) => { await runInitQuery(c, app, provisional.lockTimeoutMs, diag, events); },
          events,
        });
        attempts.push({ workerId: id, config, pool });
        return id;
      },
      collides: async (app) => {
        step = 'collision';
        const r = await runInProtocolContext({ kind: 'machinery', activity: 'collision' },
          () => current().pool.query({ text: COLLISION_SQL, values: [app], query_timeout: COLLISION_QUERY_TIMEOUT_MS } as pg.QueryConfig));
        const hit = (r.rows[0]?.n as number) > 0;
        if (hit) await endPool(current().pool);
        return hit;
      },
      autotest: async () => {
        const a = current();
        if (!sync) {
          step = 'sync_config';
          const read = d.seams?.readSync ?? readSyncConfig;
          sync = await runInProtocolContext({ kind: 'machinery', activity: 'sync_config' }, () => read(a.pool, provisional.lockTimeoutMs));
          logSyncConfig(sync, 'boot', events);
          if (!syncCommitAccepted(sync.synchronousCommit)) {
            throw new ProtocolConfigViolation('synchronous_commit', 'synchronous_commit fora de on/remote_apply', { value: sync.synchronousCommit });
          }
        }
        step = 'parity';
        await runInProtocolContext({ kind: 'machinery', activity: 'parity' }, () => checkParity(d.appPool, a.pool, provisional.queryTimeoutMs));
        step = 'autotest';
        await runAutotest({ config: a.config, diag, events });
      },
    });
    const a = current();
    const params = deriveParams({ ...d.params, syncCommit: sync!.synchronousCommit as ProtocolParams['syncCommit'] });
    step = 'register_jobs';
    await d.registerJobs();
    step = 'runtime';
    const runtime = new ProtocolRuntime({
      pool: a.pool, config: a.config, params, workerId, diag, events, clock: d.clock,
      autotestPassed: () => true, // o runtime só existe depois do autoteste aprovado
      handlers: d.handlers,
      pollMs: d.seams?.pollMs,
      ...(d.seams?.maintenanceEveryMs !== undefined
        ? { maintenanceIntervalMs: d.seams.maintenanceEveryMs, maintenanceJitterMs: 0 }
        : { maintenanceIntervalMs: d.maintenanceSchedule?.intervalMs, maintenanceJitterMs: d.maintenanceSchedule?.jitterMs }),
      shutdownGraceMs: d.shutdownGraceSeconds === undefined ? undefined : d.shutdownGraceSeconds * 1000,
      batchTxMaxMs: d.batchTxMaxSeconds === undefined ? undefined : d.batchTxMaxSeconds * 1000,
      envelopeFactory: d.seams?.envelopeFactory, sweepFactory: d.seams?.sweepFactory,
    });
    const lists = runtime.envelope.sqlstateLists;
    const productionLists = lists === PRODUCTION_SQLSTATE_LISTS && lists.group1 === PRODUCTION_GROUP1 && lists.group2 === PRODUCTION_GROUP2;
    if (!productionLists && !d.seams?.envelopeFactory) throw new ProtocolConfigViolation('sqlstate_lists', 'listas do envoltório diferentes das constantes de produção');
    events('worker.boot', 'info', {
      worker_id: workerId, hostname: d.host.hostname, pid: d.host.pid,
      sqlstate_lists: { group1: lists.group1.length, group2: lists.group2.length }, production_lists: productionLists,
      synchronous_commit: params.syncCommit,
      params: { ttl_s: params.leaseSeconds, hb_s: params.heartbeatSeconds, hbl_ms: params.heartbeatLockTimeoutMs, hbq_ms: params.heartbeatQueryTimeoutMs,
        sf_s: params.selfFenceSeconds, g_s: params.recoveryGraceSeconds, lt_ms: params.lockTimeoutMs, st_ms: params.statementTimeoutMs,
        it_ms: params.idleInTxTimeoutMs, cc_ms: params.connectionCheckMs },
    });
    const w = new WorkerProcess(runtime, a.pool, d, workerId, params);
    w.start();
    return w;
  } catch (e) {
    return fail(e);
  }
}

/** Fecha um pool sem deixar o erro escapar (o timer de prazo total limita a espera). */
async function endPool(p: pg.Pool): Promise<void> {
  await p.end().catch(() => undefined);
}

export class WorkerProcess {
  private shutdownPromise: Promise<number> | undefined;
  private unresolvedTimer: TimerHandle | undefined;
  private deadlineFired = false;

  constructor(readonly runtime: ProtocolRuntime, private readonly pool: pg.Pool, private readonly d: BootDeps,
    readonly workerId: string, readonly params: DerivedParams) {}

  /** Inicia o runtime (pausa de boot, sonda, varredura e laço) e a verificação da L16. */
  start(): void {
    this.runtime.start();
    this.scheduleUnresolvedCheck();
  }

  get stopping(): boolean { return this.shutdownPromise !== undefined; }

  /** Prontidão do processo (G6): `shutting_down` desde o início do encerramento; senão, a do runtime. */
  readiness(): Readiness {
    return this.stopping ? { ready: false, reason: 'shutting_down' } : this.runtime.readiness();
  }

  /** L16 (SA:790): conjunto não vazio por mais que TTL + G → `worker.orphan_unresolved` e encerramento com 1. */
  private scheduleUnresolvedCheck(): void {
    const limitMs = (this.params.leaseSeconds + this.params.recoveryGraceSeconds) * 1000;
    this.unresolvedTimer = this.d.clock.timers.setTimer(UNRESOLVED_CHECK_EVERY_MS, () => {
      this.unresolvedTimer = undefined;
      if (this.stopping) return;
      if (!this.runtime.orphans.checkUnresolved(limitMs, () => { void this.shutdown(1, 'orphan_unresolved'); })) this.scheduleUnresolvedCheck();
    });
  }

  /**
   * Encerramento (SA §9; PR 3), idempotente: devolve o código de saída e chama `exit` com ele. `requested = 1` (L16) sai
   * com 1 mesmo sem órfão; o conjunto não vazio depois das contenções também sai com 1.
   */
  shutdown(requested: 0 | 1, reason: string): Promise<number> {
    if (this.shutdownPromise) return this.shutdownPromise;
    const { events, clock } = this.d;
    if (this.unresolvedTimer) clock.timers.clearTimer(this.unresolvedTimer);
    this.unresolvedTimer = undefined;
    events('worker.shutdown', 'info', { reason, requested });
    // timer de prazo total em duas fases (SA §9, v3.6.13): cancelamento em T − CA, saída em T
    const deadlineMs = this.d.seams?.deadlineMs ?? shutdownDeadlineMs(this.params, this.d.shutdownGraceSeconds ?? DEFAULT_SHUTDOWN_GRACE_SECONDS);
    const cancelAt = Math.max(0, deadlineMs - this.params.acquireTimeoutMs);
    let deliveries: CancelDelivery[] = [];
    const cancelTimer = clock.timers.setTimer(cancelAt, () => {
      deliveries = this.runtime.startCancelPhase(deadlineMs - cancelAt);
      events('worker.shutdown_cancel_phase', 'warn', { deadline_ms: deadlineMs, commits: deliveries.length });
    });
    const deadline = clock.timers.setTimer(deadlineMs, () => this.onDeadline(deadlineMs, deliveries));
    this.shutdownPromise = (async () => {
      let code: number;
      try {
        await this.runtime.drain();
        await endPool(this.pool);
        await this.runtime.settleContainment();
        await endPool(this.d.appPool);
        code = requested === 1 || !this.runtime.orphans.isEmpty ? 1 : 0;
      } catch (e) {
        events('worker.shutdown_error', 'error', { error: (e as Error)?.name ?? 'erro' });
        code = 1;
      }
      clock.timers.clearTimer(cancelTimer);
      clock.timers.clearTimer(deadline);
      if (this.deadlineFired) return 1; // o timer já saiu com 1 (fora dos testes, o processo já terminou)
      events('worker.stopped', code === 0 ? 'info' : 'warn', { code, orphans: this.runtime.orphans.size });
      this.d.exit(code);
      return code;
    })();
    return this.shutdownPromise;
  }

  /**
   * Fase 2 do timer, em T: identidades dos `COMMIT` pendentes em `worker.orphan_unresolved` com o estado da entrega do
   * CancelRequest; encerramento real das conexões do protocolo (F-15), sem esperar `pool.end()`, o batimento em voo nem
   * a operação em andamento; `exit(1)`.
   */
  private onDeadline(deadlineMs: number, deliveries: readonly CancelDelivery[]): void {
    const sent = new Map(deliveries.map((d) => [`${d.pid}|${d.bs}`, d.delivery]));
    const orphans = this.runtime.pendingCommits().map((c) => {
      const st = sent.get(`${c.identity.pid}|${c.identity.bs}`);
      return { channel: c.channel, pid: c.identity.pid, bs: c.identity.bs, delivery: st === 'confirmed' ? 'confirmed' : st === undefined ? 'not_sent' : 'not_confirmed' };
    });
    this.deadlineFired = true;
    if (orphans.length) this.d.events('worker.orphan_unresolved', 'error', { reason: 'shutdown_deadline', orphans });
    const destroyed = this.runtime.destroyConnections();
    void endPool(this.pool); // `pool.end()` (API pública): fecha as ociosas; as emprestadas já foram descartadas acima
    this.d.events('worker.shutdown_deadline', 'error', { deadline_ms: deadlineMs, orphans: orphans.length, destroyed });
    this.d.exit(1);
  }
}

/** T = SG + LT + HBQ + LT (ms; SA §9): espera do handler, TX-F de uma execução (PR 4), batimento em voo, liberação. */
export function shutdownDeadlineMs(p: Pick<DerivedParams, 'lockTimeoutMs' | 'heartbeatQueryTimeoutMs'>, shutdownGraceSeconds: number): number {
  return shutdownGraceSeconds * 1000 + p.lockTimeoutMs + p.heartbeatQueryTimeoutMs + p.lockTimeoutMs;
}
