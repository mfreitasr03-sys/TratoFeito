import type { Clock } from '../../shared/clock.js';
import type { OrphanRegistry } from './channels.js';
import { runInProtocolContext } from './context.js';
import { DedicatedClient } from './dedicated-client.js';
import type { ProtocolEvents } from './events.js';
import type { WorkGate } from './gate.js';
import type { InitDiagnostics } from './init-query.js';
import { SWEEP_PERIOD_MS, type DerivedParams } from './params.js';

/** Limiar do alerta por log de `worker.foreign_role_session`: 2 × P_sw = 70 s de portão fechado (RM V3617-02; L14). */
export const FOREIGN_ROLE_ALERT_MS = 2 * SWEEP_PERIOD_MS;
import type { ProtocolConnectionConfig } from './protocol-pool.js';
import { RateLimiter } from './rate-limit.js';
import { sealFields } from './seal.js';

/**
 * Varredura de órfãos `SyncRep` (SYSTEM_ARCHITECTURE §3.4, "Varredura de órfãos `SyncRep`").
 *
 * Alcance: só sessões com o prefixo `tfp1:`; as dos handlers nunca são alcançadas. `Client` dedicado mantido aberto
 * entre execuções; conexão inválida, ausente ou com consulta ativa é destruída e recriada no início da varredura.
 *
 * Concluir "sem órfão" exige exatamente 3 amostras completas, todas conclusivas, dentro de P_am = LT. `state` nulo
 * da mesma sessão na terceira amostra, `disabled` e sessão `tfp1:` de outra role são falha. O lote de término
 * (órfãos da própria role com `age ≥ A_t`) roda mesmo numa varredura classificada como falha, desde que a consulta
 * tenha respondido. Falha = portão fechado; nunca é lida como ausência de órfãos.
 *
 * Saída: além das colunas da especificação (pid, bs, qs, application_name, age, usename), a consulta devolve
 * `state`, `wait_event_type`, `wait_event` e a comparação com `session_user`, necessários à classificação no cliente.
 */
export interface WaitEventPredicate { readonly type: string; readonly event: string }
export const SYNC_REP_WAIT: WaitEventPredicate = Object.freeze({ type: 'IPC', event: 'SyncRep' });

export function sweepSql(w: WaitEventPredicate): string {
  return "SELECT pid, to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS bs, "
    + "to_char(query_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS qs, application_name, usename, "
    + '(usename IS DISTINCT FROM session_user) AS foreign_role, state, wait_event_type, wait_event, '
    + 'extract(epoch FROM clock_timestamp() - query_start)::float8 AS age '
    + "FROM pg_stat_activity WHERE left(application_name, 5) = 'tfp1:' AND (usename IS DISTINCT FROM session_user "
    + `OR (state = 'active' AND wait_event_type = '${w.type}' AND wait_event = '${w.event}') OR state = 'disabled' OR state IS NULL)`;
}

export function terminateBatchSql(w: WaitEventPredicate, withTerminate: boolean): string {
  return `SELECT a.pid${withTerminate ? ', pg_terminate_backend(a.pid) AS term' : ''} FROM unnest($1::int[], $2::text[], $3::text[]) AS o(pid, bs, qs) `
    + 'JOIN pg_stat_activity a ON a.pid = o.pid AND a.backend_start = o.bs::timestamptz AND a.query_start = o.qs::timestamptz '
    + `WHERE a.wait_event = '${w.event}' AND left(a.application_name, 5) = 'tfp1:' AND a.usename = session_user`;
}

export const REREAD_NULL_SQL = 'SELECT state FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz';

export interface SweepRow {
  pid: number; bs: string; qs: string | null; application_name: string; usename: string | null; foreign_role: boolean;
  state: string | null; wait_event_type: string | null; wait_event: string | null; age: number | null;
}

export type SweepFailure = 'connection' | 'query' | 'inconclusive' | 'disabled' | 'foreign_role' | 'null_state' | 'autotest' | 'batch';

export interface SweepResult {
  readonly ok: boolean;
  readonly orphanFound: boolean;
  readonly failures: readonly SweepFailure[];
  readonly terminated: number;
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface SweepDeps {
  readonly config: ProtocolConnectionConfig;
  readonly params: DerivedParams;
  readonly orphans: OrphanRegistry;
  readonly gate: WorkGate;
  readonly events: ProtocolEvents;
  readonly diag: InitDiagnostics;
  readonly clock: Clock;
  autotestPassed(): boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const key = (r: { pid: number; bs: string }) => `${r.pid}|${r.bs}`;

export class OrphanSweep {
  /** Predicado do evento de espera; só a subclasse do módulo interno o troca (TY3 (m), CI sem réplica). */
  protected waitEvent: WaitEventPredicate = SYNC_REP_WAIT;
  private conn: DedicatedClient | undefined;
  private running = false;
  private timer: ReturnType<Clock['timers']['setTimer']> | undefined;
  private readonly failLimiter: RateLimiter;
  private readonly foreignLimiter: RateLimiter;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: SweepDeps) {
    this.failLimiter = new RateLimiter(deps.clock.time);
    this.foreignLimiter = new RateLimiter(deps.clock.time);
    this.sleep = deps.sleep ?? realSleep;
    if (new.target === OrphanSweep) this.sealTestPoints();
  }

  /** Lacra o predicado de espera (PR2B-09). */
  protected sealTestPoints(): void { sealFields(this, ['waitEvent']); }

  /** Fonte de dados das amostras; a subclasse de teste pode injetar linhas sintéticas (TY3 (m14)). */
  protected async sample(c: DedicatedClient, timeoutMs: number): Promise<SweepRow[]> {
    return (await c.query<SweepRow>(sweepSql(this.waitEvent), [], timeoutMs)).rows;
  }

  protected async reread(c: DedicatedClient, row: { pid: number; bs: string }, timeoutMs: number): Promise<string | null | undefined> {
    const r = await c.query<{ state: string | null }>(REREAD_NULL_SQL, [row.pid, row.bs], timeoutMs);
    return r.rowCount === 0 ? undefined : r.rows[0].state;
  }

  /** Agenda as varreduras a cada P_sw entre inícios (ou ao fim da anterior, se durar mais). Tarefa própria. */
  start(): void {
    const tick = () => {
      const t0 = this.deps.clock.time.now();
      void this.runOnce().finally(() => {
        const wait = Math.max(0, SWEEP_PERIOD_MS - (this.deps.clock.time.now() - t0));
        this.timer = this.deps.clock.timers.setTimer(wait, tick);
      });
    };
    tick();
  }

  stop(): void {
    if (this.timer) this.deps.clock.timers.clearTimer(this.timer);
    this.timer = undefined;
    this.conn?.destroy();
    this.conn = undefined;
  }

  /** Uma varredura. Sequencial: nunca há duas em voo. */
  runOnce(): Promise<SweepResult> {
    return runInProtocolContext({ kind: 'machinery', activity: 'sweep' }, () => this.runOnceInContext());
  }

  private async runOnceInContext(): Promise<SweepResult> {
    if (this.running) throw new Error('varredura já em curso');
    this.running = true;
    const startedAt = this.deps.clock.time.now();
    const t0 = Date.now();
    try {
      const r = await this.execute();
      const result: SweepResult = { ...r, startedAt, durationMs: Date.now() - t0 };
      this.deps.gate.recordSweep({ ok: result.ok, orphanFound: result.orphanFound, startedAt });
      if (!result.ok) {
        const h = this.failLimiter.hit('sweep_failed');
        if (h.emit) this.deps.events('worker.sweep_failed', 'warn', { failures: result.failures, suppressed: h.suppressed });
      }
      return result;
    } finally {
      this.running = false;
    }
  }

  private async ensureConnection(): Promise<DedicatedClient | null> {
    if (this.conn && this.conn.valid && !this.conn.busy) return this.conn;
    if (this.conn) {
      if (!this.conn.valid) this.deps.events('worker.sweep_conn_lost', 'warn', { reason: this.conn.lossReason ?? 'unknown' });
      this.conn.destroy();
      this.conn = undefined;
    }
    const c = new DedicatedClient(this.deps.config, this.deps.params.acquireTimeoutMs, 'sweep', this.deps.events);
    try {
      await c.open(this.deps.params.lockTimeoutMs, this.deps.diag);
      this.conn = c;
      return c;
    } catch {
      c.destroy();
      return null;
    }
  }

  private async execute(): Promise<Omit<SweepResult, 'startedAt' | 'durationMs'>> {
    const { params } = this.deps;
    const failures = new Set<SweepFailure>();
    if (!this.deps.autotestPassed()) failures.add('autotest');
    const c = await this.ensureConnection();
    if (!c) return { ok: false, orphanFound: false, failures: [...failures, 'connection'], terminated: 0 };
    const LT = params.lockTimeoutMs;
    const interval = Math.min(200, LT / 4);
    const qtSeconds = params.queryTimeoutMs / 1000;
    const atSeconds = params.terminateAgeMs / 1000;
    const bootWindow = this.deps.gate.inBootWindow();
    const firstSent = Date.now();
    const nullSeen = new Map<string, number[]>();
    const toTerminate = new Map<string, SweepRow>();
    let orphanFound = false;
    let samples = 0;
    let responded = false;
    let lastNullRows: SweepRow[] = [];
    for (let i = 1; i <= 3; i++) {
      const left = LT - (Date.now() - firstSent);
      if (left < 1) { failures.add('inconclusive'); break; }
      let rows: SweepRow[];
      try {
        rows = await this.sample(c, left);
      } catch {
        failures.add(responded ? 'inconclusive' : 'query');
        break;
      }
      responded = true;
      samples++;
      lastNullRows = [];
      for (const r of rows) {
        if (this.deps.orphans.has(r.pid, r.bs)) continue; // contenção já em curso no próprio processo
        if (r.foreign_role) {
          failures.add('foreign_role');
          const h = this.foreignLimiter.hit('foreign_role_session');
          if (h.emit) {
            const closedMs = this.deps.gate.closedForMs();
            this.deps.events('worker.foreign_role_session', 'error', {
              usename: r.usename, application_name: r.application_name, pid: r.pid, gate_closed_ms: closedMs, suppressed: h.suppressed,
              // L14 (RM V3617-02): alerta por log com limiar de 2 × P_sw (70 s) de portão fechado; o canal externo é do PR 6.
              alert: closedMs >= FOREIGN_ROLE_ALERT_MS,
            });
          }
          continue;
        }
        if (r.state === 'disabled') { failures.add('disabled'); continue; }
        if (r.state === null) {
          const seen = nullSeen.get(key(r)) ?? [];
          seen.push(i);
          nullSeen.set(key(r), seen);
          if (i === 3) lastNullRows.push(r);
          continue;
        }
        if (r.state === 'active' && r.wait_event_type === this.waitEvent.type && r.wait_event === this.waitEvent.event) {
          const age = r.age ?? 0;
          if (bootWindow || age > qtSeconds) orphanFound = true;
          if (age >= atSeconds && r.qs) toTerminate.set(key(r), r);
        }
      }
      if (i < 3) await this.sleep(interval);
    }
    if (samples === 3) {
      for (const r of lastNullRows) {
        const seen = nullSeen.get(key(r)) ?? [];
        if (seen.length > 1) { failures.add('null_state'); continue; } // a mesma sessão nula de novo na terceira
        const left = LT - (Date.now() - firstSent);
        if (left < 1) { failures.add('null_state'); continue; }
        try {
          const s = await this.reread(c, r, left);
          if (s === null) failures.add('null_state');
        } catch {
          failures.add('inconclusive');
        }
      }
    } else if (!failures.has('query')) {
      failures.add('inconclusive');
    }
    let terminated = 0;
    if (responded && toTerminate.size) {
      const rows = [...toTerminate.values()];
      const args = [rows.map((r) => r.pid), rows.map((r) => r.bs), rows.map((r) => r.qs)];
      try {
        const term = await c.query(terminateBatchSql(this.waitEvent, true), args, LT);
        terminated = term.rowCount ?? 0;
        await this.sleep(params.containmentWaitMs);
        await c.query(terminateBatchSql(this.waitEvent, false), args, LT);
      } catch {
        failures.add('batch');
      }
    }
    return { ok: failures.size === 0, orphanFound, failures: [...failures], terminated };
  }
}
