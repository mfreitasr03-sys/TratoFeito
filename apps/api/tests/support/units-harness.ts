/**
 * Montagem das suítes das unidades de posse (S0.2 PR 2c-1): o harness do protocolo (pool `tfp1:`, envoltório de teste,
 * eventos capturados) mais a conexão dedicada do heartbeat, as dependências das unidades e fixtures de `jobs`.
 * Relógio das unidades: o real (`systemClock`) por padrão, porque os orçamentos têm pausas reais de 1 s e 2 s e os
 * testes de banco dependem de tempo do servidor; o `ManualClock` do harness continua medindo os eventos do envoltório.
 *
 * Observação do TY1–TY3 (TEST_STRATEGY, "Observação"): `installObserver` envolve `pg.Client.prototype.query` e, numa
 * conexão `tfp1:`, executa `current_setting(...)` na MESMA transação, imediatamente antes da instrução observada.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import pg from 'pg';
import { systemClock, type Clock } from '../../src/shared/clock.js';
import { HeartbeatConnection } from '../../src/worker/protocol/dedicated-client.js';
import type { UnitDeps } from '../../src/worker/protocol/units/common.js';
import { protocolHarness, type HarnessOptions } from './protocol-harness.js';

export function unitsHarness(o: HarnessOptions & { unitsClock?: Clock } = {}) {
  const h = protocolHarness(o);
  const deps: UnitDeps = { envelope: h.envelope, params: h.params, events: h.cap.events, clock: o.unitsClock ?? systemClock, orphans: h.orphans };
  const hb = new HeartbeatConnection(h.config, h.params.heartbeatQueryTimeoutMs, h.params.lockTimeoutMs, h.diag, h.cap.events);
  const close = async () => { hb.close(); await h.pool.end().catch(() => {}); };
  return { ...h, deps, hb, close };
}
export type UnitsHarness = ReturnType<typeof unitsHarness>;

export interface JobFixture {
  type?: string; status?: string; attempts?: number; max_attempts?: number; last_error?: string | null; dedup_key?: string | null;
  prestart_returns?: number; run_at_offset_s?: number;
}

export async function insertJob(admin: pg.Client, f: JobFixture = {}): Promise<string> {
  const r = await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, max_attempts, last_error, dedup_key, prestart_returns, run_at)
     VALUES ($1, '{"k":1}', $2, $3, $4, $5, $6, $7, clock_timestamp() + make_interval(secs => $8)) RETURNING id`,
    [f.type ?? 's02.unit', f.status ?? 'queued', f.attempts ?? 0, f.max_attempts ?? 5, f.last_error ?? null, f.dedup_key ?? null,
      f.prestart_returns ?? 0, f.run_at_offset_s ?? -1]);
  return r.rows[0].id;
}

export async function jobRow(admin: pg.Client, id: string): Promise<Record<string, any>> {
  return (await admin.query(`SELECT *, to_char(claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS claimed_us,
    to_char(locked_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS locked_us,
    (locked_at - claimed_at) AS mark FROM jobs WHERE id = $1`, [id])).rows[0];
}

/** Envelhece o lease (e o `locked_at`, preservando a marca relativa a `claimed_at`) por SQL de teste. */
export async function ageLease(admin: pg.Client, id: string, seconds: number): Promise<void> {
  await admin.query(`UPDATE jobs SET lease_expires_at = clock_timestamp() - make_interval(secs => $2) WHERE id = $1`, [id, seconds]);
}

const OBS_SQL = "SELECT current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st, "
  + "current_setting('idle_in_transaction_session_timeout') AS it, current_setting('client_connection_check_interval') AS cc, "
  + "current_setting('client_min_messages') AS cmm, current_setting('synchronous_commit') AS sc, current_setting('transaction_isolation') AS iso";

export interface Observation { text: string; app: string; lt: string; st: string; it: string; cc: string; cmm: string; sc: string; iso: string }

export function installObserver(match: (text: string) => boolean) {
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  const records: Observation[] = [];
  proto.query = function (this: pg.Client, cfg: unknown, values?: unknown, cb?: unknown) {
    const text = typeof cfg === 'string' ? cfg : (cfg as { text?: string } | null)?.text;
    const app = (this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '';
    if (typeof text === 'string' && app.startsWith('tfp1:') && match(text) && typeof cb !== 'function' && typeof values !== 'function') {
      return (async () => {
        const r = (await orig.call(this, OBS_SQL)) as pg.QueryResult;
        records.push({ text, app, ...(r.rows[0] as Omit<Observation, 'text' | 'app'>) });
        return orig.call(this, cfg, values);
      })();
    }
    return orig.call(this, cfg, values, cb);
  };
  return { records, uninstall: () => { proto.query = orig; } };
}

/** `current_setting` numa sessão nova do mesmo banco (o "—" da tabela da §3.4). */
export async function serverDefaults(admin: pg.Client): Promise<{ lt: string; st: string; it: string; cc: string }> {
  return (await admin.query("SELECT current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st, "
    + "current_setting('idle_in_transaction_session_timeout') AS it, current_setting('client_connection_check_interval') AS cc")).rows[0];
}

/** Formato de `current_setting` para um valor em ms (o PostgreSQL normaliza: 500 → '500ms', 5000 → '5s', 0 → '0'). */
export function pgMs(ms: number): string {
  if (ms === 0) return '0';
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}min`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}
