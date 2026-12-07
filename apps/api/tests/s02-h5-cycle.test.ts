/**
 * S0.2 PR 4, H5.4 — TX-F no ciclo e encerramento (SYSTEM_ARCHITECTURE §9, passos 2–7, errata D-H3-4; §5.4, regras A, B e C;
 * decisões D-H5-1 a D-H5-3). Runtime composto (ProtocolRuntime real, handler `market.ingest` registrado) e unidades.
 *
 * - TG4-L: SIGTERM com o lote real → TX-F `shutdown` (uma execução) **antes** da liberação, pelo módulo.
 * - SG vencido com o handler preso fora do porto → TX-F pelo ciclo, depois do porto fechado, com os contadores publicados.
 * - SG vencido com um lote em voo → o ciclo espera o lote (desfeito pelo sinal) e só então fecha a run.
 * - TX3 confirmada → nenhuma TX-F (regra A); posse perdida → nenhuma TX-F do ciclo.
 * - Recuperação enquanto a TX-F do antigo está aberta → pula o job; recupera depois do COMMIT dela.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMarketHandlers } from '../src/modules/market-radar/jobs.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import { clearHandlers, handlerFor } from '../src/shared/jobs.js';
import { TX2_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-batch.js';
import { TXF_RUN_CAS_J_SQL } from '../src/worker/bodies/run-close.js';
import type { RuntimeHandler } from '../src/worker/protocol/runtime/job-cycle.js';
import { runTx1, runTxf } from '../src/worker/protocol/units/ingest.js';
import { RecoveryState, runRecovery } from '../src/worker/protocol/units/recovery.js';
import { HEARTBEAT_REGULAR_SQL, REVOKE_GRACEFUL_SQL } from '../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { composedRuntime, type Composed } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, jobRow, unitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GRACE = 1500;
const PS = () => smallParams({ heartbeatSeconds: 1, leaseSeconds: 6, recoveryGraceSeconds: 1, selfFenceSeconds: 5,
  heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 6000 });

beforeAll(async () => {
  admin = await adminClient();
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h5c_ctl (source_id uuid PRIMARY KEY, hold boolean NOT NULL DEFAULT false)');
  await admin.query('GRANT SELECT ON public.tf_test_h5c_ctl TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h5c_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      WHILE EXISTS (SELECT 1 FROM public.tf_test_h5c_ctl WHERE source_id = NEW.source_id AND hold) LOOP PERFORM pg_sleep(0.02); END LOOP;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5c_ctl ON public.market_listings');
  await admin.query('CREATE TRIGGER tf_test_h5c_ctl BEFORE INSERT ON public.market_listings FOR EACH ROW EXECUTE FUNCTION public.tf_test_h5c_ctl()');
  clearHandlers();
  registerMarketHandlers();
});
afterAll(async () => {
  clearHandlers();
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5c_ctl ON public.market_listings');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h5c_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h5c_ctl');
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h5c_ctl'); });
afterEach(async () => {
  await admin.query('UPDATE public.tf_test_h5c_ctl SET hold = false');
  for (const c of closers.splice(0).reverse()) await c.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

let seq = 0;
async function sourceRow(): Promise<{ id: string; code: string }> {
  const code = `s02h5c-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H5c', 'api_provider', 'approved', 'contrato sintético de teste', '{"store":true,"display":true,"aggregate":true,"redistribute":false}', true) RETURNING id`, [code])).rows[0].id;
  touched.push(id);
  return { id, code };
}
class Pages implements MarketSourceAdapter {
  constructor(public code: string, public pages: string[][], public onFetch?: (i: number) => Promise<void> | void) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor === null ? 0 : Number(cursor);
    await this.onFetch?.(i);
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown): CandidateListing {
    return { externalId: raw as string, category: 'car', brand: 'Marca H5', model: `Modelo ${raw as string}`, version: 'Base', manufactureYear: 2020,
      modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000 };
  }
}
function queryLog() {
  const log: { t: number; text: string; app: string }[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string };
    const app = String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '');
    if (app.startsWith('tfp1:')) log.push({ t: Date.now(), app, text: typeof cfg === 'string' ? cfg : cfg?.text ?? '' });
    return orig.apply(this, args);
  };
  return { texts: () => log.map((q) => q.text), uninstall: () => { proto.query = orig; } };
}
async function composed(handlers?: (t: string) => RuntimeHandler | undefined, params = PS()): Promise<Composed> {
  const c = composedRuntime({ role: 'app', params, shutdownGraceMs: GRACE, maintenanceEveryMs: 60_000,
    handlers: handlers ?? ((t) => (t === 'market.ingest' ? handlerFor('market.ingest') : undefined)) });
  closers.push({ close: () => c.close() });
  c.rt.start();
  await expect.poll(() => c.rt.gate.inBootWindow(), { timeout: 15_000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await c.rt.sweep.runOnce(); } catch { /* varredura em curso */ } return c.rt.gate.isOpen(); }, { timeout: 10_000, interval: 100 }).toBe(true);
  await expect.poll(() => c.rt.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
  return c;
}
const ingestJob = async (code: string) => (await admin.query("INSERT INTO jobs (type, payload, run_at) VALUES ('market.ingest', $1, clock_timestamp()) RETURNING id", [JSON.stringify({ source: code })])).rows[0].id as string;
const runsOfJob = async (jobId: string) => (await admin.query('SELECT status, error_code, error_message, seen_count, created_count FROM market_ingestion_runs WHERE job_id = $1', [jobId])).rows;
const pausedOn = async (app: string) => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event = 'PgSleep'", [app])).rows[0].n > 0;

describe('Encerramento com a TX-F (SA §9; D-H5-1)', () => {
  it('TG4-L: SIGTERM com o lote real → TX-F shutdown do módulo (uma execução) antes da liberação; nenhuma TX-F do ciclo', async () => {
    const s = await sourceRow();
    registerAdapter(s.code, () => new Pages(s.code, [['A1', 'A2']])); adapters.push(s.code);
    await admin.query('INSERT INTO public.tf_test_h5c_ctl (source_id, hold) VALUES ($1, true)', [s.id]);
    const c = await composed();
    const log = queryLog();
    try {
      const id = await ingestJob(s.code);
      await expect.poll(() => pausedOn(c.app), { timeout: 15_000, interval: 50 }).toBe(true);
      const drained = c.rt.drain();
      await sleep(200);
      await admin.query('UPDATE public.tf_test_h5c_ctl SET hold = false WHERE source_id = $1', [s.id]);
      await drained;
      const t = log.texts();
      const iF = t.indexOf(TXF_RUN_CAS_J_SQL); const iR = t.indexOf(REVOKE_GRACEFUL_SQL);
      expect(iF).toBeGreaterThan(-1);
      expect(iF).toBeLessThan(iR);
      expect(t.filter((x) => x === TXF_RUN_CAS_J_SQL)).toHaveLength(1);
      expect(await runsOfJob(id)).toEqual([expect.objectContaining({ status: 'failed', error_code: 'shutdown', created_count: 0 })]);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento' });
      expect(c.cap.named('job.txf_by_cycle')).toEqual([]);
      // ordem real dos eventos: TX-F fechada, depois a liberação
      expect(c.cap.log.filter((e) => e.event === 'job.txf_closed' || e.event === 'job.shutdown_released').map((e) => e.event)).toEqual(['job.txf_closed', 'job.shutdown_released']);
    } finally { log.uninstall(); }
  });

  it('SG vencido com o handler preso fora do porto (fetchPage) → TX-F shutdown pelo ciclo com os contadores publicados; liberação', async () => {
    const s = await sourceRow();
    registerAdapter(s.code, () => new Pages(s.code, [['B1', 'B2'], ['B3']], async (i) => { if (i === 1) await new Promise(() => {}); })); adapters.push(s.code);
    const c = await composed();
    const log = queryLog();
    try {
      const id = await ingestJob(s.code);
      await expect.poll(async () => (await admin.query('SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1', [s.id])).rows[0].n, { timeout: 15_000, interval: 50 }).toBe(2);
      await sleep(100);
      const t0 = Date.now();
      await c.rt.drain();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(GRACE - 100);
      expect(await runsOfJob(id)).toEqual([{ status: 'failed', error_code: 'shutdown', error_message: 'ciclo: SG vencido com o handler em curso', seen_count: 2, created_count: 2 }]);
      expect(c.cap.named('job.txf_by_cycle').map((e) => [e.fields.result, e.fields.rows])).toEqual([['closed', 1]]);
      expect(c.cap.named('job.txf_closed').map((e) => [e.fields.single, e.fields.executions])).toEqual([[true, 1]]);
      const t = log.texts();
      expect(t.indexOf(TXF_RUN_CAS_J_SQL)).toBeLessThan(t.indexOf(REVOKE_GRACEFUL_SQL));
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento' });
    } finally { log.uninstall(); }
  });

  it('§9 passos 5 → 6: a TX-F do ciclo roda com o batimento ainda ativo (batimentos durante a espera de lock da TX-F) e só depois ele é parado', async () => {
    const s = await sourceRow();
    registerAdapter(s.code, () => new Pages(s.code, [['H1'], ['H2']], async (i) => { if (i === 1) await new Promise(() => {}); })); adapters.push(s.code);
    const c = await composed(undefined, smallParams({ heartbeatSeconds: 1, leaseSeconds: 6, recoveryGraceSeconds: 1, selfFenceSeconds: 5,
      heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 3500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 6000 }));
    const log = queryLog();
    const lk = await adminClient('tf_test_h5c_lock');
    try {
      const id = await ingestJob(s.code);
      await expect.poll(async () => (await admin.query('SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1', [s.id])).rows[0].n, { timeout: 15_000, interval: 50 }).toBe(1);
      const run = (await admin.query('SELECT id FROM market_ingestion_runs WHERE job_id = $1', [id])).rows[0].id;
      await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run]);
      const drained = c.rt.drain();
      await expect.poll(() => log.texts().includes(TXF_RUN_CAS_J_SQL), { timeout: 10_000, interval: 20 }).toBe(true);
      await sleep(2500); // a TX-F espera o lock (LT 3,5 s)
      await lk.query('ROLLBACK');
      await drained;
      const t = log.texts();
      const iF = t.indexOf(TXF_RUN_CAS_J_SQL); const iR = t.indexOf(REVOKE_GRACEFUL_SQL);
      expect(t.slice(iF, iR).filter((x) => x === HEARTBEAT_REGULAR_SQL).length).toBeGreaterThanOrEqual(1);
      expect((await runsOfJob(id))[0]).toMatchObject({ status: 'failed', error_code: 'shutdown' });
    } finally { log.uninstall(); await lk.end(); }
  });

  it('SG vencido com um lote em voo → o ciclo espera o lote (desfeito pelo sinal) e só depois fecha a run; nenhuma escrita do lote', async () => {
    const s = await sourceRow();
    let go: (() => void) | undefined;
    const gate = new Promise<void>((r) => { go = r; });
    registerAdapter(s.code, () => new Pages(s.code, [['C1'], ['C2', 'C3']], async (i) => { if (i === 1) await gate; })); adapters.push(s.code);
    const c = await composed();
    const log = queryLog();
    try {
      const id = await ingestJob(s.code);
      await expect.poll(async () => (await admin.query('SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1', [s.id])).rows[0].n, { timeout: 15_000, interval: 50 }).toBe(1);
      // o lote da 2ª página fica preso no gatilho além de SG
      await admin.query('INSERT INTO public.tf_test_h5c_ctl (source_id, hold) VALUES ($1, true)', [s.id]);
      go!();
      await expect.poll(() => pausedOn(c.app), { timeout: 10_000, interval: 50 }).toBe(true);
      const drained = c.rt.drain();
      await sleep(GRACE + 800);
      expect(log.texts().filter((x) => x === TXF_RUN_CAS_J_SQL)).toEqual([]); // SG vencido, mas o lote ainda em voo: nenhuma TX-F
      await admin.query('UPDATE public.tf_test_h5c_ctl SET hold = false WHERE source_id = $1', [s.id]);
      await drained;
      const t = log.texts();
      const iF = t.indexOf(TXF_RUN_CAS_J_SQL);
      expect(iF).toBeGreaterThan(t.lastIndexOf(TX2_RUN_FENCE_J_SQL));
      expect(t.slice(t.lastIndexOf(TX2_RUN_FENCE_J_SQL), iF)).toContain('ROLLBACK'); // o lote foi desfeito antes da TX-F
      expect(t.filter((x) => x === TXF_RUN_CAS_J_SQL)).toHaveLength(1);
      expect((await runsOfJob(id))[0]).toMatchObject({ status: 'failed', error_code: 'shutdown', created_count: 1 });
      expect(c.cap.named('job.txf_by_cycle').map((e) => e.fields.result)).toEqual(['closed']);
      expect((await admin.query('SELECT external_id FROM market_listings WHERE source_id = $1 ORDER BY 1', [s.id])).rows.map((r) => r.external_id)).toEqual(['C1']);
    } finally { log.uninstall(); }
  });

  it('TX3 confirmada antes do SIGTERM (regra A) → nenhuma TX-F; a do ciclo é recusada (tx3_confirmed)', async () => {
    const s = await sourceRow();
    let after = false;
    const h: RuntimeHandler = async (_p, ctx) => {
      const r1 = await ctx.ingest.tx1({ sourceId: s.id, uploadId: null });
      if (r1.kind !== 'created') throw new Error(r1.kind);
      await ctx.ingest.tx3({ runId: r1.run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
        counters: { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 }, upload: null, absences: null, retry: null });
      after = true;
      await new Promise(() => {});
    };
    const c = await composed((t) => (t === 's02.h5_confirmed' ? h : undefined));
    const log = queryLog();
    try {
      const id = (await admin.query("INSERT INTO jobs (type, payload, run_at) VALUES ('s02.h5_confirmed', '{}', clock_timestamp()) RETURNING id")).rows[0].id;
      await expect.poll(() => after, { timeout: 15_000, interval: 20 }).toBe(true);
      await c.rt.drain();
      expect(log.texts().filter((x) => x === TXF_RUN_CAS_J_SQL)).toEqual([]);
      expect(c.cap.named('job.txf_by_cycle').map((e) => [e.fields.result, e.fields.reason])).toEqual([['skipped', 'tx3_confirmed']]);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'succeeded' });
    } finally { log.uninstall(); }
  });

  it('posse perdida (batimento com 0 linhas) e SG vencido com o handler preso → nenhuma TX-F (nem do ciclo); run fica para a regra (a)', async () => {
    const s = await sourceRow();
    let ready = false;
    const h: RuntimeHandler = async (_p, ctx) => {
      const r1 = await ctx.ingest.tx1({ sourceId: s.id, uploadId: null });
      if (r1.kind !== 'created') throw new Error(r1.kind);
      ready = true;
      await new Promise(() => {}); // preso fora do porto
    };
    const c = await composed((t) => (t === 's02.h5_lost' ? h : undefined));
    const log = queryLog();
    try {
      const id = (await admin.query("INSERT INTO jobs (type, payload, run_at) VALUES ('s02.h5_lost', '{}', clock_timestamp()) RETURNING id")).rows[0].id;
      await expect.poll(() => ready, { timeout: 15_000, interval: 20 }).toBe(true);
      await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [id]);
      await sleep(2500); // ao menos um batimento com 0 linhas (HB 1 s)
      await c.rt.drain();
      expect(log.texts().filter((x) => x === TXF_RUN_CAS_J_SQL)).toEqual([]);
      expect(c.cap.named('job.txf_by_cycle')).toEqual([]);
      expect((await admin.query('SELECT status FROM market_ingestion_runs WHERE job_id = $1', [id])).rows).toEqual([{ status: 'running' }]);
    } finally { log.uninstall(); }
  });
});

describe('Recuperação enquanto a TX-F do antigo está aberta (matriz H5 #15)', () => {
  it('a recuperação (SKIP LOCKED) pula o job com a TX-F segurando o FOR KEY SHARE; depois do COMMIT dela, recupera', async () => {
    let held = false; let release: (() => void) | undefined;
    const marked = new Set<number>();
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (conn, _m, text) => {
      if (text === TXF_RUN_CAS_J_SQL) marked.add(conn.id);
      if (text === 'COMMIT' && marked.has(conn.id) && !held) { held = true; await new Promise<void>((r) => { release = r; }); }
      return 'pass' as const;
    } });
    closers.push({ close: () => proxy.close() });
    const old = unitsHarness({ role: 'app', params: smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5, heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15 }), proxy });
    const rec = unitsHarness({ role: 'app', params: smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5, heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15 }) });
    closers.push(old, rec);
    const s = await sourceRow();
    const job = (await admin.query(
      `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
       VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h5') RETURNING id AS "jobId", lease_token AS token`)).rows[0];
    const r1 = await runTx1(rec.deps, job, { sourceId: s.id, uploadId: null });
    if (r1.kind !== 'created') throw new Error(r1.kind);
    const p = runTxf(old.deps, job, { runId: r1.run.id, code: 'error', message: 'x', counters: { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 } }, { single: false });
    await expect.poll(() => held, { timeout: 5000, interval: 20 }).toBe(true);
    await ageLease(admin, job.jobId, 60);
    expect(await runRecovery(rec.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [] });
    release!();
    expect(await p).toEqual({ kind: 'closed', rows: 1 });
    expect(await runRecovery(rec.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: job.jobId }] });
    expect((await admin.query('SELECT status, error_code FROM market_ingestion_runs WHERE id = $1', [r1.run.id])).rows[0]).toEqual({ status: 'failed', error_code: 'error' });
  });
});
