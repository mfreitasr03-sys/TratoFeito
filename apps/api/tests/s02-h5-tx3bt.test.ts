/**
 * S0.2 PR 4, H5.2 — BT na TX3 (SYSTEM_ARCHITECTURE §6.2 e §3.4; D-H4-4/D-H5-4): o prazo total BT é verificado antes de
 * **cada instrução do corpo** da TX3, nunca do `COMMIT` (do envoltório) nem da releitura NV9. O estouro é um ROLLBACK
 * **conhecido** (nada enviado depois do prazo): `not_confirmed/deadline`, sem releitura e sem nova execução. As regras do H3
 * (confirmed, lost, indeterminate, releitura) não mudam.
 *
 * Casos: antes da primeira escrita; entre instruções (a instrução em curso termina e a seguinte é recusada); durante uma
 * instrução que passa de ST (`57014`); durante o `COMMIT` (sem guarda: confirma); `COMMIT` confirmado sem resposta
 * (releitura (i), nunca timeout); timeout e nova TX3 dentro do prazo.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx3Request } from '../src/shared/ingest-port.js';
import { TX3_REREAD_SQL, TX3_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-finalize.js';
import { Containment } from '../src/worker/protocol/contention.js';
import { DEFAULT_BATCH_TX_MAX_MS, runTx1, runTx3 } from '../src/worker/protocol/units/ingest.js';
import { ManualClock } from './support/manual-clock.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const touched: string[] = [];
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
const units = (params = P(), proxy?: PgProxy) => {
  let containment: Containment | undefined;
  const h = unitsHarness({ role: 'app', params, proxy, contain: (s) => { void containment!.start(s); } });
  containment = new Containment({ config: h.config, params: h.params, orphans: h.orphans, events: h.cap.events, diag: h.diag, autotestPassed: () => true, timers: new ManualClock().timers });
  closers.push(h);
  return h;
};
const ZERO = () => 0;

beforeAll(async () => {
  admin = await adminClient();
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h5b_ctl (run_id uuid PRIMARY KEY, sleep_s float8 NOT NULL DEFAULT 0)');
  await admin.query('GRANT SELECT ON public.tf_test_h5b_ctl TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h5b_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h5b_ctl WHERE run_id = OLD.id;
      IF FOUND AND c.sleep_s > 0 THEN PERFORM pg_sleep(c.sleep_s); END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5b_ctl ON public.market_ingestion_runs');
  await admin.query('CREATE TRIGGER tf_test_h5b_ctl BEFORE UPDATE ON public.market_ingestion_runs FOR EACH ROW EXECUTE FUNCTION public.tf_test_h5b_ctl()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5b_ctl ON public.market_ingestion_runs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h5b_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h5b_ctl');
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h5b_ctl'); });
afterEach(async () => { for (const h of closers.splice(0).reverse()) await h.close(); });

let seq = 0;
async function jRun(h: UnitsHarness) {
  const src = (await admin.query(`INSERT INTO market_sources (code, name, kind) VALUES ($1, 'S0.2 H5b', 'api_provider') RETURNING id`, [`s02h5b-${++seq}-${Date.now() % 1_000_000}`])).rows[0].id;
  touched.push(src);
  const job = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h5b')
     RETURNING id AS "jobId", lease_token AS token`)).rows[0] as { jobId: string; token: string };
  const r = await runTx1(h.deps, job, { sourceId: src, uploadId: null });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { job, run: r.run, src };
}
const COUNTERS = { seen: 2, created: 2, updated: 0, priceChanges: 0, rejected: 0 };
const req = (runId: string, over: Partial<Tx3Request> = {}): Tx3Request => ({ runId, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
  counters: COUNTERS, upload: null, absences: null, retry: null, ...over });
const rateLimited = (runId: string, code: string): Tx3Request => req(runId, { status: 'partial', errorCode: 'rate_limited', errorMessage: 'limite',
  retry: { type: 'market.ingest', payload: { source: code }, runAt: new Date(Date.now() + 60_000), dedupKey: `market.ingest:${code}:retry` } });
const runRow = async (id: string) => (await admin.query('SELECT status, error_code, seen_count FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];
const retryJobs = async (code: string) => (await admin.query('SELECT id FROM jobs WHERE dedup_key = $1', [`market.ingest:${code}:retry`])).rows;
const mine = (rec: ReturnType<typeof installPgRecorder>, app: string) => rec.queries.filter((q) => q.client.applicationName === app).map((q) => q.text);

describe('BT na TX3 (SA §6.2): antes de cada instrução do corpo; estouro = ROLLBACK conhecido, sem releitura nem nova execução', () => {
  it('BT respeitado: confirma; o padrão é o mesmo da TX2 (45 s)', async () => {
    expect(DEFAULT_BATCH_TX_MAX_MS).toBe(45_000);
    const h = units();
    const { job, run } = await jRun(h);
    expect(await runTx3(h.deps, job, req(run.id), { batchTxMaxMs: 10_000 })).toEqual({ state: 'confirmed', via: 'committed', executions: 1 });
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', seen_count: 2 });
  });

  it('antes da primeira escrita (BT 0): nenhuma instrução do corpo enviada; not_confirmed/deadline, uma execução, sem releitura', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    const rec = installPgRecorder();
    try {
      expect(await runTx3(h.deps, job, req(run.id), { batchTxMaxMs: 0, random: ZERO })).toEqual({ state: 'not_confirmed', executions: 1, detail: 'deadline' });
      const q = mine(rec, h.app);
      expect(q).not.toContain(TX3_RUN_FENCE_J_SQL);
      expect(q).not.toContain(TX3_REREAD_SQL);
      expect(q[q.length - 1]).toBe('ROLLBACK');
    } finally { rec.uninstall(); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running', seen_count: 0 });
    expect(h.cap.named('job.tx3_not_confirmed').map((e) => e.fields.cause)).toEqual(['deadline']);
  });

  it('durante uma instrução e entre instruções: o CAS da run (lento) termina depois do BT; o enqueue seguinte é recusado → ROLLBACK de tudo', async () => {
    const h = units();
    const { job, run, src } = await jRun(h);
    const code = (await admin.query('SELECT code FROM market_sources WHERE id = $1', [src])).rows[0].code;
    await admin.query('INSERT INTO public.tf_test_h5b_ctl (run_id, sleep_s) VALUES ($1, 0.6)', [run.id]);
    const rec = installPgRecorder();
    try {
      expect(await runTx3(h.deps, job, rateLimited(run.id, code), { batchTxMaxMs: 300, random: ZERO })).toEqual({ state: 'not_confirmed', executions: 1, detail: 'deadline' });
      const q = mine(rec, h.app);
      expect(q.some((t) => /^UPDATE market_ingestion_runs SET status=\$2/.test(t))).toBe(true); // o CAS foi enviado (antes do prazo) e terminou
      expect(q.some((t) => /INSERT INTO jobs/.test(t))).toBe(false); // o enqueue, depois do prazo, não
      expect(q).not.toContain(TX3_REREAD_SQL);
      expect(q[q.length - 1]).toBe('ROLLBACK');
    } finally { rec.uninstall(); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    expect(await retryJobs(code)).toEqual([]);
    // timeout e nova TX3 dentro do prazo: confirma (o estouro não deixou nada para trás)
    expect(await runTx3(h.deps, job, rateLimited(run.id, code), { batchTxMaxMs: 10_000 })).toMatchObject({ state: 'confirmed' });
    expect(await runRow(run.id)).toMatchObject({ status: 'partial', error_code: 'rate_limited' });
    expect(await retryJobs(code)).toHaveLength(1);
  });

  it('instrução que passa de ST: 57014 (resultado conhecido), not_confirmed/57014, sem releitura e sem nova execução', async () => {
    const h = units(P({ statementTimeoutMs: 600, lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h);
    await admin.query('INSERT INTO public.tf_test_h5b_ctl (run_id, sleep_s) VALUES ($1, 2)', [run.id]);
    const rec = installPgRecorder();
    try {
      expect(await runTx3(h.deps, job, req(run.id), { batchTxMaxMs: 10_000, random: ZERO })).toEqual({ state: 'not_confirmed', executions: 1, detail: '57014' });
      expect(mine(rec, h.app)).not.toContain(TX3_REREAD_SQL);
    } finally { rec.uninstall(); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });

  it('durante o COMMIT: sem guarda; a última instrução começa antes do BT, o COMMIT vem depois dele e a TX3 confirma', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query('INSERT INTO public.tf_test_h5b_ctl (run_id, sleep_s) VALUES ($1, 0.6)', [run.id]);
    const t0 = Date.now();
    expect(await runTx3(h.deps, job, req(run.id), { batchTxMaxMs: 300 })).toEqual({ state: 'confirmed', via: 'committed', executions: 1 });
    expect(Date.now() - t0).toBeGreaterThan(300);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded' });
  });

  it('COMMIT confirmado sem resposta: releitura (i) → confirmed (nunca timeout), mesmo com BT curto', async () => {
    const st = { marked: new Set<number>(), dropped: false };
    const rules: ProxyRules = {
      onClientMessage: (conn, _m, text) => { if (text === TX3_RUN_FENCE_J_SQL && !st.dropped) st.marked.add(conn.id); return 'pass'; },
      onServerMessage: (conn, m, ctx) => {
        if (ctx.pendingQuery === 'COMMIT' && st.marked.has(conn.id) && !st.dropped) { st.dropped = true; return 'close'; }
        return [m.bytes];
      },
    };
    const proxy = await startPgProxy(testDbTarget(), rules);
    closers.push({ close: () => proxy.close() });
    const h = units(P(), proxy);
    const { job, run } = await jRun(h);
    expect(await runTx3(h.deps, job, req(run.id), { batchTxMaxMs: 2000, random: ZERO })).toEqual({ state: 'confirmed', via: 'reread', executions: 1 });
    expect(st.dropped).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded' });
    expect(h.cap.named('job.tx3_not_confirmed')).toEqual([]);
  });

  it('lost e indeterminate inalterados com BT: zumbi (token trocado) → lost pelo fence do job', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]);
    expect(await runTx3(h.deps, job, req(run.id), { batchTxMaxMs: 10_000 })).toMatchObject({ state: 'lost', detail: 'job_fence' });
  });
});
