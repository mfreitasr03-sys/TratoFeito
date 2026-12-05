/**
 * S0.2 PR 4, H4 — TX2: fence da run nos lotes, orçamento, prazo total BT e `ctx.signal` (SYSTEM_ARCHITECTURE §3.2, §3.4,
 * §6.2 e §9; decisões D-H4-1 a D-H4-4). O lote é o **real** (unidade `tx2` do caminho J, ou o porto D), pausado quando
 * preciso por um gatilho de teste em `market_listings` (laço de `pg_sleep` enquanto a linha de controle pede; limitado por
 * ST, não por LT). Estado persistido conferido em todos os casos (runs, jobs, anúncios, mudanças).
 *
 * - TY5 (tx2): abertura A, SET LOCAL LT/ST/IT/CC na instrução (1); canal bloqueado não abre; ociosidade além de IT → 25P03,
 *   resultado desconhecido, sem nova tentativa, nada escrito, locks liberados (TQ2).
 * - TF1–TF5, TF7 (fence com funções reais) e TK1 (parte do lote).
 * - TJ1-L–TJ6b-L e TJ8-L (revogação da posse com o lote real aberto; o TJ9-L completo é do H7).
 * - Orçamento (D-H4-2): 55P03 e 40P01 contam (4 execuções); contadores e telemetria só do lote confirmado (idempotência);
 *   57014 não conta (TQ3); resultado desconhecido nunca é refeito; BT (TQ1); sinal antes da execução, na pausa, por item e
 *   por página; posse perdida e abort sem `fail()` (D-H4-3); SIGTERM com o lote real → liberação graceful (regra B).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_PATH } from '../src/modules/market-radar/ingestion.direct.js';
import { runSourceForJob } from '../src/modules/market-radar/ingestion.service.js';
import { registerMarketHandlers } from '../src/modules/market-radar/jobs.js';
import { normalizeCandidate } from '../src/modules/market-radar/normalize.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import { IngestAbortedError, IngestUnitError, JobAbortReason, LeaseLostError, TxDeadlineExceededError, type JobIngestPort, type Tx2Item, type Tx3Request } from '../src/shared/ingest-port.js';
import { clearHandlers, handlerFor } from '../src/shared/jobs.js';
import { DEFAULT_WORKER_PROCESS_PARAMS } from '../src/worker/params-env.js';
import { TX2_JOB_FENCE_SQL, TX2_LEASE_DEADLINE_SQL, TX2_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-batch.js';
import { Containment } from '../src/worker/protocol/contention.js';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { createIngestPort, DEFAULT_BATCH_TX_MAX_MS, runTx0, runTx1, runTx2, runTx3, TX2_MAX_EXECUTIONS } from '../src/worker/protocol/units/ingest.js';
import { runOrphanRelease } from '../src/worker/protocol/units/maintenance.js';
import { RecoveryState, runRecovery } from '../src/worker/protocol/units/recovery.js';
import { runRevoke, type RevokeKind } from '../src/worker/protocol/units/revoke.js';
import { REVOKE_SELECT_SQL } from '../src/worker/protocol/units/sql.js';
import { ManualClock } from './support/manual-clock.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { composedRuntime } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, insertJob, installObserver, jobRow, serverDefaults, unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, statementTimeoutMs: 20_000, idleInTxTimeoutMs: 25_000, ...over });
/** Harness das unidades; com `proxy`, a contenção real do COMMIT órfão (como no TL6). */
const units = (params = P(), proxy?: PgProxy) => {
  let containment: Containment | undefined;
  // role 'app' (a da DATABASE_URL, a mesma da conexão de conferência): as esperas aparecem em pg_stat_activity
  const h = unitsHarness({ role: 'app', params, proxy, contain: (s) => { void containment!.start(s); } });
  containment = new Containment({ config: h.config, params: h.params, orphans: h.orphans, events: h.cap.events, diag: h.diag, autotestPassed: () => true, timers: new ManualClock().timers });
  closers.push(h);
  return h;
};
const ZERO = () => 0;

beforeAll(async () => {
  admin = await adminClient();
  // gatilho de teste do lote real: pausa (enquanto `hold`), atraso e falha injetada, por fonte, em market_listings
  await admin.query(`CREATE TABLE IF NOT EXISTS public.tf_test_h4_ctl (source_id uuid PRIMARY KEY, hold boolean NOT NULL DEFAULT false,
    hold_at text, sleep_s float8 NOT NULL DEFAULT 0, fail_code text, fail_at text, fail_first_n int NOT NULL DEFAULT 0)`);
  await admin.query('CREATE SEQUENCE IF NOT EXISTS public.tf_test_h4_fail_seq');
  await admin.query('GRANT SELECT ON public.tf_test_h4_ctl TO PUBLIC');
  await admin.query('GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.tf_test_h4_fail_seq TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h4_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h4_ctl WHERE source_id = NEW.source_id;
      IF NOT FOUND THEN RETURN NEW; END IF;
      IF c.sleep_s > 0 THEN PERFORM pg_sleep(c.sleep_s); END IF;
      IF c.hold_at IS NULL OR c.hold_at = NEW.external_id THEN
        WHILE EXISTS (SELECT 1 FROM public.tf_test_h4_ctl WHERE source_id = NEW.source_id AND hold) LOOP PERFORM pg_sleep(0.02); END LOOP;
      END IF;
      SELECT * INTO c FROM public.tf_test_h4_ctl WHERE source_id = NEW.source_id;
      IF c.fail_code IS NOT NULL AND (c.fail_at IS NULL OR c.fail_at = NEW.external_id)
         AND (c.fail_first_n = 0 OR nextval('public.tf_test_h4_fail_seq') <= c.fail_first_n) THEN
        RAISE EXCEPTION 'falha injetada no lote (teste H4)' USING ERRCODE = c.fail_code;
      END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h4_ctl ON public.market_listings');
  await admin.query('CREATE TRIGGER tf_test_h4_ctl BEFORE INSERT OR UPDATE ON public.market_listings FOR EACH ROW EXECUTE FUNCTION public.tf_test_h4_ctl()');
  clearHandlers();
  registerMarketHandlers();
});
afterAll(async () => {
  clearHandlers();
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h4_ctl ON public.market_listings');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h4_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h4_ctl');
  await admin.query('DROP SEQUENCE IF EXISTS public.tf_test_h4_fail_seq');
  // nada de run running nem de run J para as suítes seguintes
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => {
  await admin.query("DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h4_ctl; SELECT setval('public.tf_test_h4_fail_seq', 1, false)");
});
afterEach(async () => {
  await admin.query('UPDATE public.tf_test_h4_ctl SET hold = false');
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of closers.splice(0).reverse()) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

/* ------------------------------------------------------------------------------------------------ fixtures */
let seq = 0;
async function sourceRow(runnable = true): Promise<{ id: string; code: string }> {
  const code = `s02h4-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H4', 'api_provider', $2, 'contrato sintético de teste', $3, $4) RETURNING id`,
    [code, runnable ? 'approved' : 'unverified', JSON.stringify({ store: runnable, display: true, aggregate: true, redistribute: false }), runnable])).rows[0].id;
  touched.push(id);
  return { id, code };
}
async function ownedJob(leaseS = 60): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + make_interval(secs => $1), clock_timestamp(), clock_timestamp(), 'h4')
     RETURNING id, lease_token`, [leaseS])).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
/** Run J `running` criada pela TX1 de verdade (fonte não arquivo). */
async function jRun(h: UnitsHarness, src: string, job?: { jobId: string; token: string }) {
  const j = job ?? await ownedJob();
  const r = await runTx1(h.deps, j, { sourceId: src, uploadId: null });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { job: j, run: r.run };
}
const candidate = (externalId: string, over: Partial<CandidateListing> = {}): CandidateListing => ({ externalId, category: 'car', brand: 'Marca H4', model: `Modelo ${externalId}`,
  version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...over });
const item = (id: string, over: Partial<CandidateListing> = {}): Tx2Item => normalizeCandidate(candidate(id, over));
const req2 = (runId: string, src: string, ids: string[]) => ({ runId, sourceId: src, items: ids.map((i) => item(i)), sourceAsOf: null });
const runRow = async (id: string) => (await admin.query('SELECT status, error_code, error_message, created_count, seen_count, job_id, job_lease_token FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];
const listingIds = async (src: string) => (await admin.query('SELECT external_id FROM market_listings WHERE source_id = $1 ORDER BY external_id', [src])).rows.map((r) => r.external_id as string);
const changesOf = async (src: string) => (await admin.query("SELECT c.type FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id WHERE l.source_id = $1 ORDER BY c.type", [src])).rows.map((r) => r.type as string);
const ctl = (src: string, o: { hold?: boolean; holdAt?: string; sleepS?: number; failCode?: string; failAt?: string; failFirstN?: number }) =>
  admin.query(`INSERT INTO public.tf_test_h4_ctl (source_id, hold, hold_at, sleep_s, fail_code, fail_at, fail_first_n) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (source_id) DO UPDATE SET hold = EXCLUDED.hold, hold_at = EXCLUDED.hold_at, sleep_s = EXCLUDED.sleep_s, fail_code = EXCLUDED.fail_code,
      fail_at = EXCLUDED.fail_at, fail_first_n = EXCLUDED.fail_first_n`,
  [src, o.hold ?? false, o.holdAt ?? null, o.sleepS ?? 0, o.failCode ?? null, o.failAt ?? null, o.failFirstN ?? 0]);
const releaseHold = (src: string) => admin.query('UPDATE public.tf_test_h4_ctl SET hold = false WHERE source_id = $1', [src]);
const failNow = (src: string) => admin.query("UPDATE public.tf_test_h4_ctl SET hold = false, fail_code = 'P0001', fail_at = NULL, fail_first_n = 0 WHERE source_id = $1", [src]);

/** Sessão com `application_name` = app esperando lock (`Lock`) ou pausada no gatilho (`PgSleep`). */
async function waitsOn(app: string, ev: 'Lock' | 'PgSleep', ms = 4000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const col = ev === 'Lock' ? "wait_event_type = 'Lock'" : "wait_event = 'PgSleep'";
    const n = (await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND ${col}`, [app])).rows[0].n;
    if (n > 0) return true;
    await sleep(20);
  }
  return false;
}
const settledWithin = async (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);

/** Lote real (unidade `tx2` do harness `hb`) pausado no gatilho, segurando o fence (1)–(3). */
async function pausedBatch(hb: UnitsHarness, job: { jobId: string; token: string }, runId: string, src: string, ids = ['P1']) {
  await ctl(src, { hold: true });
  const p = runTx2(hb.deps, job, req2(runId, src, ids));
  p.catch(() => undefined);
  expect(await waitsOn(hb.app, 'PgSleep')).toBe(true);
  return { p, commit: async () => { await releaseHold(src); return p; }, rollback: async () => { await failNow(src); await p.catch(() => undefined); } };
}
const lockClient = async () => { const c = await adminClient('tf_test_h4_lock'); extra.push(c); return c; };

/* ------------------------------------------------------------------------------------------------ TY5 */
describe('TY5 — tx2: abertura A, SET LOCAL LT/ST/IT/CC na instrução (1), canal job_unit', () => {
  it('tfp1:, read committed, warning, LT/ST/IT/CC da unidade (≠ servidor); fence em três instruções na ordem; canal bloqueado → nenhum BEGIN', async () => {
    const h = units(P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 }));
    const sd = await serverDefaults(admin);
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    const rec = installPgRecorder();
    try {
      expect(await runTx2(h.deps, job, req2(run.id, src, ['A0']))).toMatchObject({ created: 1 });
      const texts = rec.queries.filter((q) => q.client.applicationName === h.app).map((q) => q.text);
      const i = texts.indexOf(TX2_RUN_FENCE_J_SQL);
      expect(i).toBeGreaterThan(0);
      expect(texts.slice(i, i + 3)).toEqual([TX2_RUN_FENCE_J_SQL, TX2_JOB_FENCE_SQL, TX2_LEASE_DEADLINE_SQL]);
    } finally { rec.uninstall(); }
    const obs = installObserver((x) => x === TX2_RUN_FENCE_J_SQL);
    try {
      expect(await runTx2(h.deps, job, req2(run.id, src, ['A1', 'A2']))).toMatchObject({ created: 2, updated: 0, priceChanges: 0 });
      expect(obs.records).toHaveLength(1);
      expect(obs.records[0]).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', lt: '600ms', st: '7s', it: '6s', cc: '2s' });
      for (const k of ['lt', 'st', 'it', 'cc'] as const) expect(obs.records[0][k], k).not.toBe(sd[k]);
      // regra do canal: órfão no canal da unidade do job → resultado desconhecido, sem abertura e sem nova execução
      h.orphans.add('job_unit', { processID: 1, secretKey: 2, pid: 3, bs: 'x' });
      const before = obs.records.length;
      await expect(runTx2(h.deps, job, req2(run.id, src, ['A3']))).rejects.toMatchObject({ name: 'IngestUnitError', unit: 'tx2', outcome: 'unknown' });
      expect(obs.records.length).toBe(before);
    } finally { obs.uninstall(); }
    expect(await listingIds(src)).toEqual(['A0', 'A1', 'A2']);
  });

  it('TY5/TQ2: ociosidade além de IT entre (1) e (2) → 25P03, resultado desconhecido, uma execução, nada escrito, R liberada', async () => {
    let hold = true;
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, t) => { if (t === TX2_JOB_FENCE_SQL && hold) { hold = false; await sleep(4500); } return 'pass' as const; } });
    closers.push({ close: () => proxy.close() });
    const h = units(P({ idleInTxTimeoutMs: 3000, statementTimeoutMs: 10_000 }), proxy);
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(units(), src); // a TX1 usa o mesmo texto do fence do job: criada fora do proxy
    const t0 = Date.now();
    await expect(runTx2(h.deps, job, req2(run.id, src, ['I1']))).rejects.toMatchObject({ name: 'IngestUnitError', unit: 'tx2', outcome: 'unknown' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3000 - 100);
    expect(h.cap.named('job.tx2_not_confirmed').map((e) => e.fields)).toEqual([expect.objectContaining({ executions: 1, cause: 'unknown' })]);
    expect(await listingIds(src)).toEqual([]);
    const probe = await lockClient();
    await probe.query('BEGIN');
    expect((await probe.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE NOWAIT', [run.id])).rowCount).toBe(1);
    await probe.query('ROLLBACK');
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  }, 30_000);
});

/* ------------------------------------------------------------------------------------------------ TF */
describe('TF1–TF5, TF7 — fence da run com funções reais', () => {
  it('TF1: lote real segurando o fence; a TX3 real aguarda (pg_stat_activity) e conclui depois do COMMIT do lote, vendo o efeito', async () => {
    const hb = units(); const h = units(P({ lockTimeoutMs: 8000 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(hb, src);
    const b = await pausedBatch(hb, job, run.id, src, ['F1']);
    const tx3req: Tx3Request = { runId: run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
      counters: { seen: 1, created: 1, updated: 0, priceChanges: 0, rejected: 0 }, upload: null, absences: null, retry: null };
    const fin = runTx3(h.deps, job, tx3req);
    expect(await waitsOn(h.app, 'Lock')).toBe(true);
    expect(await settledWithin(fin, 500)).toBe(false);
    expect(await b.commit()).toMatchObject({ created: 1 });
    expect(await fin).toEqual({ state: 'confirmed', via: 'committed', executions: 1 });
    expect(await listingIds(src)).toEqual(['F1']);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', created_count: 1 });
  });

  it('TF2: como TF1, com ROLLBACK do lote → a TX3 conclui; nenhum efeito do lote', async () => {
    const hb = units(); const h = units(P({ lockTimeoutMs: 8000 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(hb, src);
    const b = await pausedBatch(hb, job, run.id, src, ['F2']);
    const fin = runTx3(h.deps, job, { runId: run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
      counters: { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 }, upload: null, absences: null, retry: null });
    expect(await waitsOn(h.app, 'Lock')).toBe(true);
    await b.rollback();
    await expect(b.p).rejects.toMatchObject({ code: 'P0001' });
    expect(await fin).toEqual({ state: 'confirmed', via: 'committed', executions: 1 });
    expect(await listingIds(src)).toEqual([]);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', created_count: 0 });
  });

  it('TF3: liberação de órfã (TX0 J, com LT) e limpeza legada contra o lote (J e D): aguardam e dão 55P03 dentro do LT; a manutenção (SKIP LOCKED) pula', async () => {
    const hb = units(); const h = units(P({ lockTimeoutMs: 700 }));
    // (a) lote J de um dono cujo lease venceu além de G (a troca de token esperaria o lote, TJ6b-L): a TX0 (regra (a)) espera o
    //     lote e desiste em LT
    const a = (await sourceRow()).id;
    const { job, run } = await jRun(hb, a);
    const b = await pausedBatch(hb, job, run.id, a, ['T1']);
    await ageLease(admin, job.jobId, 60);
    const other = await ownedJob();
    const t0 = Date.now();
    const p0 = runTx0(h.deps, other, a);
    expect(await waitsOn(h.app, 'Lock')).toBe(true);
    expect(await p0).toEqual({ kind: 'not_committed', outcome: 'error', sqlstate: '55P03' });
    expect(Date.now() - t0).toBeLessThan(700 + 1500);
    // a manutenção pula a run travada (SKIP LOCKED): nada liberado, sem esperar
    const m0 = Date.now();
    const om = await runOrphanRelease(h.deps);
    expect(om.kind).toBe('committed'); // a run do lote (travada) é pulada; a regra (a) não a alcança enquanto o lote está aberto
    expect(Date.now() - m0).toBeLessThan(1500);
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    await b.commit();
    // depois do lote: a TX0 libera a run (regra (a))
    expect(await runTx0(h.deps, other, a)).toMatchObject({ kind: 'committed', leaseLost: 1 });
    // (b) lote D (run legada, job_id nulo, > 60 min) × limpeza legada (regra (b)) pela TX0 J
    const d = (await sourceRow()).id;
    const legacy = (await admin.query("INSERT INTO market_ingestion_runs (source_id, started_at) VALUES ($1, now() - interval '61 minutes') RETURNING id", [d])).rows[0].id;
    await ctl(d, { hold: true });
    const pd = DIRECT_PATH.tx2(req2(legacy, d, ['D1']));
    pd.catch(() => undefined);
    await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE 'INSERT INTO market_listings%'")).rows[0].n, { timeout: 4000 }).toBe(1);
    expect(await runTx0(h.deps, other, d)).toEqual({ kind: 'not_committed', outcome: 'error', sqlstate: '55P03' });
    expect((await runRow(legacy)).status).toBe('running');
    await releaseHold(d);
    expect(await pd).toMatchObject({ created: 1 });
    expect(await runTx0(h.deps, other, d)).toMatchObject({ kind: 'committed', stale: 1 });
  });

  it('TF4: liberação primeiro (FOR UPDATE aberto), lote depois → o lote aguarda, o fence (1) devolve 0, LeaseLostError, nada gravado', async () => {
    const hb = units(P({ lockTimeoutMs: 8000 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(hb, src);
    const rel = await lockClient();
    await rel.query('BEGIN');
    await rel.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    await rel.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'lease_lost', finished_at = clock_timestamp() WHERE id = $1", [run.id]);
    const p = runTx2(hb.deps, job, req2(run.id, src, ['L1']));
    p.catch(() => undefined);
    expect(await waitsOn(hb.app, 'Lock')).toBe(true);
    await rel.query('COMMIT');
    await expect(p).rejects.toMatchObject({ name: 'LeaseLostError', fence: 'run' });
    expect(await listingIds(src)).toEqual([]);
    expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'lease_lost' });
  });

  it('TF5: lease vencido enquanto o lote esperava lock → rejeitado pela instrução (3) (clock_timestamp), nada gravado', async () => {
    const hb = units(P({ lockTimeoutMs: 8000 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(hb, src);
    const lk = await lockClient();
    await lk.query('BEGIN');
    await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    await admin.query("UPDATE jobs SET lease_expires_at = clock_timestamp() + interval '1200 milliseconds' WHERE id = $1", [job.jobId]);
    const p = runTx2(hb.deps, job, req2(run.id, src, ['E1']));
    p.catch(() => undefined);
    expect(await waitsOn(hb.app, 'Lock')).toBe(true);
    await sleep(1800); // o lease vence com o lote esperando em (1); a transação do lote começou antes
    await lk.query('ROLLBACK');
    await expect(p).rejects.toMatchObject({ name: 'LeaseLostError', fence: 'deadline' });
    expect(await listingIds(src)).toEqual([]);
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });

  it('TF7: o lote nunca executa UPDATE na própria run (nenhuma instrução da TX2 em market_ingestion_runs além do fence (1)); caminhos J e D', async () => {
    const h = units();
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    await runTx2(h.deps, job, req2(run.id, src, ['R1', 'R2']));
    const rec = installPgRecorder();
    try {
      // lote com novos, existentes (preço e atributos mudam) e indisponível
      expect(await runTx2(h.deps, job, { runId: run.id, sourceId: src, sourceAsOf: '2026-01-01',
        items: [item('R1', { priceCents: 4_000_000 }), item('R2', { mileage: 41000, available: false }), item('R3')] })).toMatchObject({ created: 1, updated: 2, priceChanges: 1 });
      const mine = rec.queries.filter((q) => q.client.applicationName === h.app).map((q) => q.text);
      expect(mine.filter((t) => /market_ingestion_runs/.test(t))).toEqual([TX2_RUN_FENCE_J_SQL]);
      expect(mine.some((t) => /UPDATE\s+market_listings/.test(t))).toBe(true);
      // caminho D: o mesmo corpo, com o fence D
      const d = (await sourceRow()).id;
      const legacy = (await admin.query('INSERT INTO market_ingestion_runs (source_id) VALUES ($1) RETURNING id', [d])).rows[0].id;
      const n0 = rec.queries.length;
      await DIRECT_PATH.tx2(req2(legacy, d, ['R9']));
      const dq = rec.queries.slice(n0).map((q) => q.text).filter((t) => /market_ingestion_runs/.test(t));
      expect(dq).toEqual([expect.stringMatching(/job_id IS NULL FOR SHARE OF r$/)]);
      await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE id = $1", [legacy]);
    } finally { rec.uninstall(); }
  });
});

/* ------------------------------------------------------------------------------------------------ TK1 */
describe('TK1 (parte do lote) — após recuperação e novo claim, nenhuma escrita de lote do worker antigo é confirmada', () => {
  it('antigo: fence (2) com o token velho → LeaseLostError; nada gravado; o novo dono grava normalmente', async () => {
    const old = units(); const neu = units();
    const src = (await sourceRow()).id;
    const id = await insertJob(admin, { type: 's02.h4_tk1' });
    const c1 = await runClaim({ ...old.deps, workerId: old.workerId });
    if (c1.kind !== 'claimed' || c1.job.id !== id) throw new Error('claim');
    const t1 = { jobId: id, token: c1.job.lease_token as string };
    await runHeartbeat(old.deps, old.hb, t1, 'initial');
    const { run } = await jRun(old, src, t1);
    expect(await runTx2(old.deps, t1, req2(run.id, src, ['K1']))).toMatchObject({ created: 1 });
    // lease vence; recuperação; novo claim e batimento do novo dono (lease renovado)
    await ageLease(admin, id, 60);
    expect(await runRecovery(neu.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id }] });
    await admin.query('UPDATE jobs SET run_at = clock_timestamp() WHERE id = $1', [id]);
    const c2 = await runClaim({ ...neu.deps, workerId: neu.workerId });
    if (c2.kind !== 'claimed') throw new Error('claim 2');
    const t2 = { jobId: id, token: c2.job.lease_token as string };
    await runHeartbeat(neu.deps, neu.hb, t2, 'initial');
    // o antigo tenta mais um lote na sua run (ainda running): fence (2) devolve 0
    await expect(runTx2(old.deps, t1, req2(run.id, src, ['K2']))).rejects.toMatchObject({ name: 'LeaseLostError', fence: 'token' });
    expect(await listingIds(src)).toEqual(['K1']);
    // o novo dono: TX0 libera a run antiga (regra (a)), TX1 cria a dele, o lote grava
    expect(await runTx0(neu.deps, t2, src)).toMatchObject({ kind: 'committed', leaseLost: 1 });
    const r2 = await runTx1(neu.deps, t2, { sourceId: src, uploadId: null });
    if (r2.kind !== 'created') throw new Error(r2.kind);
    expect(await runTx2(neu.deps, t2, req2(r2.run.id, src, ['K3']))).toMatchObject({ created: 1 });
    // e o antigo, agora com a run liberada: fence (1) devolve 0
    await expect(runTx2(old.deps, t1, req2(run.id, src, ['K4']))).rejects.toMatchObject({ name: 'LeaseLostError', fence: 'run' });
    expect(await listingIds(src)).toEqual(['K1', 'K3']);
    expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'lease_lost' });
  });
});

/* ------------------------------------------------------------------------------------------------ TJ-L */
describe('TJ1-L–TJ8-L — revogação da posse do job com o lote real aberto', () => {
  const PT = () => P({ lockTimeoutMs: 2500 });
  async function claimed(h: UnitsHarness) {
    await insertJob(admin);
    const r = await runClaim({ ...h.deps, workerId: h.workerId });
    if (r.kind !== 'claimed') throw new Error(r.kind);
    await runHeartbeat(h.deps, h.hb, { jobId: r.job.id, token: r.job.lease_token }, 'initial');
    return { id: r.job.id as string, token: r.job.lease_token as string };
  }
  /** Lote real do dono (harness próprio, mesmo par job/token), pausado no gatilho. */
  async function ownerBatch(j: { id: string; token: string }) {
    const hb = units(PT());
    const src = (await sourceRow()).id;
    const t = { jobId: j.id, token: j.token };
    const { run } = await jRun(hb, src, t);
    return { hb, src, run, ...(await pausedBatch(hb, t, run.id, src, ['J1'])) };
  }

  it('TJ1-L: heartbeat com o lote real aberto não espera e renova (1 linha)', async () => {
    const h = units(PT());
    const j = await claimed(h);
    const b = await ownerBatch(j);
    const t0 = Date.now();
    expect(await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.token }, 'regular')).toMatchObject({ kind: 'renewed' });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(await b.commit()).toMatchObject({ created: 1 });
  });

  it('TJ2-L: recuperação (SKIP LOCKED) pula a linha com o lote real aberto e a recupera depois do commit do lote', async () => {
    const h = units(PT());
    const j = await claimed(h);
    const b = await ownerBatch(j);
    await ageLease(admin, j.id, 60);
    const t0 = Date.now();
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [] });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(await b.commit()).toMatchObject({ created: 1 });
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: j.id }] });
  });

  for (const [k, after] of [
    ['complete', { status: 'succeeded' }],
    ['fail', { status: 'queued', attempts: 1, last_error: 'falhou' }],
    ['graceful', { status: 'queued', attempts: 0, last_error: 'liberado no encerramento' }],
  ] as [RevokeKind, Record<string, unknown>][]) {
    const id = k === 'complete' ? 'TJ3-L (parte 1)' : k === 'fail' ? 'TJ4-L' : 'TJ5-L';
    it(`${id}: ${k} do próprio dono espera o lote real, confirma só depois do commit; a TX2 seguinte devolve 0 em (2)`, async () => {
      const h = units(PT());
      const j = await claimed(h);
      const b = await ownerBatch(j);
      const p = runRevoke(h.deps, k, { jobId: j.id, token: j.token, error: 'falhou' });
      expect(await waitsOn(h.app, 'Lock')).toBe(true);
      expect(await jobRow(admin, j.id)).toMatchObject({ status: 'running', lease_token: j.token });
      expect(await b.commit()).toMatchObject({ created: 1 });
      expect(await p).toEqual({ kind: 'revoked', executions: 1 });
      expect(await jobRow(admin, j.id)).toMatchObject({ ...after, lease_token: null });
      if (k === 'fail') {
        const s = (await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp())::float AS s FROM jobs WHERE id = $1', [j.id])).rows[0].s;
        expect(s).toBeGreaterThan(25); expect(s).toBeLessThanOrEqual(30);
      }
      await expect(runTx2(b.hb.deps, { jobId: j.id, token: j.token }, req2(b.run.id, b.src, ['J2']))).rejects.toMatchObject({ name: 'LeaseLostError', fence: 'token' });
      expect(await listingIds(b.src)).toEqual(['J1']);
    });
  }

  it('TJ3-L (parte 2): com o lote real aberto, 3 × 55P03 na conclusão (job inalterado), job.revoke_timeout; recuperação pula; lote termina; recuperação aplica', async () => {
    const h = units(P({ lockTimeoutMs: 400 }));
    const j = await claimed(h);
    const b = await ownerBatch(j);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.token }, 'regular')).toMatchObject({ kind: 'renewed' });
    expect(await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.token }, 'regular')).toMatchObject({ kind: 'renewed' });
    const before = await jobRow(admin, j.id);
    const rec = installPgRecorder();
    let result;
    try {
      const p = runRevoke(h.deps, 'complete', { jobId: j.id, token: j.token });
      expect(await waitsOn(h.app, 'Lock')).toBe(true);
      result = await p;
      const sel = rec.queries.filter((q) => q.client.applicationName === h.app && q.text === REVOKE_SELECT_SQL);
      expect(sel).toHaveLength(3);
      expect(sel.every((q) => q.outcome === 'error' && (q.error as { code?: string }).code === '55P03')).toBe(true);
    } finally { rec.uninstall(); }
    expect(result).toEqual({ kind: 'gave_up', executions: 3 });
    expect(h.cap.named('job.revoke_timeout')).toHaveLength(1);
    const mid = await jobRow(admin, j.id);
    expect({ status: mid.status, attempts: mid.attempts, lease_token: mid.lease_token }).toEqual({ status: before.status, attempts: before.attempts, lease_token: before.lease_token });
    await ageLease(admin, j.id, 60);
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [] });
    expect(await b.commit()).toMatchObject({ created: 1 });
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: j.id, ns: false }] });
    expect(await jobRow(admin, j.id)).toMatchObject({ status: 'queued', attempts: 1, lease_token: null });
  });

  it('TJ6a-L/TJ6b-L: UPDATE manual de status / de lease_token sem FOR UPDATE espera o lote real (índice da 015)', async () => {
    const h = units(PT());
    const j = await claimed(h);
    for (const sql of ["UPDATE jobs SET status='queued' WHERE id = $1", 'UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1']) {
      const b = await ownerBatch(j);
      const m = await lockClient();
      await m.query("SET lock_timeout = '800ms'");
      let err: { code?: string } | undefined;
      await m.query('BEGIN');
      try { await m.query(sql, [j.id]); } catch (e) { err = e as { code?: string }; }
      await m.query('ROLLBACK');
      expect(err?.code).toBe('55P03');
      await b.rollback();
    }
  });

  it('TJ8-L: zumbi (token trocado; o NOVO tem o lote real aberto) → 0 linhas imediatamente, sem esperar nem repetir; job do NOVO inalterado; revogação antes do lote: o fence (2) espera e devolve 0', async () => {
    const old = units(PT()); const neu = units(PT());
    const jOld = await claimed(old);
    await admin.query("UPDATE jobs SET status = 'queued', lease_token = NULL, lease_expires_at = NULL, locked_at = NULL WHERE id = $1", [jOld.id]);
    const r = await runClaim({ ...neu.deps, workerId: neu.workerId });
    if (r.kind !== 'claimed') throw new Error(r.kind);
    const jNew = { id: r.job.id as string, token: r.job.lease_token as string };
    expect(jNew.id).toBe(jOld.id);
    await runHeartbeat(neu.deps, neu.hb, { jobId: jNew.id, token: jNew.token }, 'initial');
    const b = await ownerBatch(jNew);
    const before = await jobRow(admin, jNew.id);
    const rec = installPgRecorder();
    try {
      for (const k of ['complete', 'fail', 'graceful'] as const) {
        const t0 = Date.now();
        expect(await runRevoke(old.deps, k, { jobId: jOld.id, token: jOld.token, error: 'x' })).toEqual({ kind: 'fenced', executions: 1 });
        expect(Date.now() - t0).toBeLessThan(500);
      }
      expect(rec.queries.filter((q) => q.client.applicationName === old.app && q.text === REVOKE_SELECT_SQL)).toHaveLength(3);
    } finally { rec.uninstall(); }
    expect(await jobRow(admin, jNew.id)).toEqual(before);
    expect(await b.commit()).toMatchObject({ created: 1 });
    // revogação antes do lote: FOR UPDATE do job aberto → o fence (2) do lote espera e, depois do commit, devolve 0
    const rv = await lockClient();
    await rv.query('BEGIN');
    await rv.query(REVOKE_SELECT_SQL, [jNew.id, jNew.token]);
    await rv.query("UPDATE jobs SET status = 'succeeded', lease_token = NULL, finished_at = clock_timestamp() WHERE id = $1", [jNew.id]);
    const p = runTx2(b.hb.deps, { jobId: jNew.id, token: jNew.token }, req2(b.run.id, b.src, ['J9']));
    p.catch(() => undefined);
    expect(await waitsOn(b.hb.app, 'Lock')).toBe(true);
    await rv.query('COMMIT');
    await expect(p).rejects.toMatchObject({ name: 'LeaseLostError', fence: 'token' });
    expect(await listingIds(b.src)).toEqual(['J1']);
  });
});

/* ------------------------------------------------------------------------------------------------ orçamento */
describe('Orçamento da TX2 (D-H4-2): 1 + 3 com a pausa da D4-7; resultado desconhecido nunca é refeito', () => {
  it('constantes: 4 execuções; BT padrão = BATCH_TX_MAX_SECONDS padrão do processo', () => {
    expect(TX2_MAX_EXECUTIONS).toBe(4);
    expect(DEFAULT_BATCH_TX_MAX_MS).toBe(DEFAULT_WORKER_PROCESS_PARAMS.batchTxMaxSeconds * 1000);
  });

  it('55P03 no fence (1) conta: 4 execuções e IngestUnitError(budget); liberado antes, a 2ª confirma', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    const rec = installPgRecorder();
    try {
      await expect(runTx2(h.deps, job, req2(run.id, src, ['B1']), { random: ZERO })).rejects.toMatchObject({ name: 'IngestUnitError', unit: 'tx2', outcome: 'budget', detail: '55P03' });
      expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TX2_RUN_FENCE_J_SQL)).toHaveLength(4);
    } finally { rec.uninstall(); }
    let n = 0;
    expect(await runTx2(h.deps, job, req2(run.id, src, ['B1']), { random: () => { if (n++ === 0) void lk.query('ROLLBACK'); return 0.9; } })).toMatchObject({ created: 1 });
    expect(n).toBe(1);
    expect(await listingIds(src)).toEqual(['B1']);
  });

  it('40P01 no meio do lote (depois de gravar o 1º item) conta e o lote é refeito inteiro; contadores e telemetria contam o lote uma vez (porto J, módulo)', async () => {
    const h = units();
    const s = await sourceRow();
    const a = new Pages(s.code, [['M1', 'M2', 'M3']]);
    registerAdapter(s.code, () => a); adapters.push(s.code);
    await ctl(s.id, { failCode: '40P01', failAt: 'M2', failFirstN: 1 });
    const job = await ownedJob();
    const port = createIngestPort(h.deps, job, { random: ZERO }).port;
    const r = await runSourceForJob(s.code, port);
    expect(r).toMatchObject({ status: 'succeeded', counters: { seen: 3, created: 3, updated: 0, priceChanges: 0, rejected: 0 } });
    expect(await listingIds(s.id)).toEqual(['M1', 'M2', 'M3']);
    expect(await changesOf(s.id)).toEqual(['first_seen', 'first_seen', 'first_seen']);
    expect(h.cap.named('job.tx2_not_confirmed')).toEqual([]);
    expect((await admin.query('SELECT nextval(\'public.tf_test_h4_fail_seq\') AS v')).rows[0].v).toBe(3); // 1 (falha injetada), 2 (a nova execução passou), 3 (esta leitura): exatamente uma falha
    if ('runId' in r) {
      expect(await runRow(r.runId)).toMatchObject({ status: 'succeeded', created_count: 3, seen_count: 3 });
      expect((await admin.query('SELECT created FROM market_run_metrics WHERE run_id = $1', [r.runId])).rows).toEqual([{ created: 3 }]);
    }
  });

  // H5 (D-H5-5; SA §3.4 "Erros que não contam", TO10): no módulo, o 57014 da TX2 fecha a run pela TX-F com `timeout` (antes: fail() com `error`)
  it('TQ3: 57014 (statement_timeout no lote) não conta: uma execução, erro original; no módulo, TX-F com timeout (TO10)', async () => {
    const h = units(P({ statementTimeoutMs: 600, lockTimeoutMs: 300, idleInTxTimeoutMs: 5000 }));
    const s = await sourceRow();
    const { job, run } = await jRun(h, s.id);
    await ctl(s.id, { sleepS: 2 });
    await expect(runTx2(h.deps, job, req2(run.id, s.id, ['Q1']))).rejects.toMatchObject({ code: '57014' });
    expect(h.cap.named('job.tx2_not_confirmed').map((e) => e.fields)).toEqual([expect.objectContaining({ executions: 1, cause: 'error', detail: '57014' })]);
    expect(await listingIds(s.id)).toEqual([]);
    // módulo: TX-F com `timeout` e a transação na mensagem (sinal auxiliar, TO10)
    const a = new Pages(s.code, [['Q2']]);
    registerAdapter(s.code, () => a); adapters.push(s.code);
    await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE id = $1", [run.id]);
    const job2 = await ownedJob();
    await expect(runSourceForJob(s.code, createIngestPort(h.deps, job2).port)).rejects.toMatchObject({ code: '57014' });
    const runs = (await admin.query('SELECT status, error_code, error_message FROM market_ingestion_runs WHERE job_id = $1', [job2.jobId])).rows;
    expect(runs).toEqual([{ status: 'failed', error_code: 'timeout', error_message: expect.stringMatching(/^tx2: canceling statement due to statement timeout/) }]);
  });

  it('resultado desconhecido (conexão derrubada no COMMIT) → IngestUnitError(unknown), sem releitura e sem nova execução', async () => {
    const st = { marked: new Set<number>(), dropped: false };
    const rules: ProxyRules = {
      onClientMessage: (conn, _m, text) => { if (text === TX2_RUN_FENCE_J_SQL && !st.dropped) st.marked.add(conn.id); return 'pass'; },
      onServerMessage: (conn, m, ctx) => {
        if (ctx.pendingQuery === 'COMMIT' && st.marked.has(conn.id) && !st.dropped) { st.dropped = true; return 'close'; }
        return [m.bytes];
      },
    };
    const proxy = await startPgProxy(testDbTarget(), rules);
    closers.push({ close: () => proxy.close() });
    const h = units(P(), proxy);
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    const rec = installPgRecorder();
    try {
      await expect(runTx2(h.deps, job, req2(run.id, src, ['U1']), { random: ZERO })).rejects.toMatchObject({ name: 'IngestUnitError', unit: 'tx2', outcome: 'unknown' });
      expect(st.dropped).toBe(true);
      expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TX2_RUN_FENCE_J_SQL)).toHaveLength(1);
    } finally { rec.uninstall(); }
    expect(h.cap.named('job.tx2_not_confirmed').map((e) => e.fields)).toEqual([expect.objectContaining({ executions: 1, cause: 'unknown' })]);
    // o COMMIT chegou ao servidor: o lote confirmou, mas não foi contado nem refeito
    expect(await listingIds(src)).toEqual(['U1']);
  });
});

/* ------------------------------------------------------------------------------------------------ BT e sinal */
describe('TQ1 (BT) e ctx.signal na TX2: lote desfeito por inteiro, nenhuma instrução nova, sem nova execução', () => {
  it('TQ1: prazo total BT esgotado antes de uma instrução → TxDeadlineExceededError, ROLLBACK, locks liberados, uma execução', async () => {
    const h = units();
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    await ctl(src, { sleepS: 0.3 });
    const rec = installPgRecorder();
    try {
      await expect(runTx2(h.deps, job, req2(run.id, src, ['D1', 'D2', 'D3', 'D4']), { batchTxMaxMs: 500 })).rejects.toBeInstanceOf(TxDeadlineExceededError);
      const mine = rec.queries.filter((q) => q.client.applicationName === h.app).map((q) => q.text);
      expect(mine.filter((t) => t === TX2_RUN_FENCE_J_SQL)).toHaveLength(1);
      expect(mine[mine.length - 1]).toBe('ROLLBACK');
      expect(mine.filter((t) => /^INSERT INTO market_listings/.test(t)).length).toBeLessThan(4);
    } finally { rec.uninstall(); }
    expect(h.cap.named('job.tx2_not_confirmed').map((e) => e.fields)).toEqual([expect.objectContaining({ executions: 1, cause: 'deadline' })]);
    expect(await listingIds(src)).toEqual([]);
    const probe = await lockClient();
    await probe.query('BEGIN');
    expect((await probe.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE NOWAIT', [run.id])).rowCount).toBe(1);
    await probe.query('ROLLBACK');
    // controle: com BT folgado, o mesmo lote confirma
    expect(await runTx2(h.deps, job, req2(run.id, src, ['D1', 'D2', 'D3', 'D4']), { batchTxMaxMs: 10_000 })).toMatchObject({ created: 4 });
  });

  it('sinal abortado durante o lote (pausa no 2º item): a instrução em curso termina, depois só o ROLLBACK; lote inteiro desfeito; IngestAbortedError(batch)', async () => {
    const h = units();
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    await ctl(src, { hold: true, holdAt: 'S2' });
    const ac = new AbortController();
    const rec = installPgRecorder();
    try {
      const p = runTx2(h.deps, job, req2(run.id, src, ['S1', 'S2', 'S3']), { signal: ac.signal });
      p.catch(() => undefined);
      expect(await waitsOn(h.app, 'PgSleep')).toBe(true);
      ac.abort();
      const n0 = rec.queries.filter((q) => q.client.applicationName === h.app).length;
      await releaseHold(src);
      await expect(p).rejects.toMatchObject({ name: 'IngestAbortedError', where: 'batch' });
      expect(rec.queries.filter((q) => q.client.applicationName === h.app).slice(n0).map((q) => q.text)).toEqual(['ROLLBACK']);
    } finally { rec.uninstall(); }
    expect(await listingIds(src)).toEqual([]);
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    // sinal já abortado antes da execução: nenhuma instrução
    const rec2 = installPgRecorder();
    try {
      await expect(runTx2(h.deps, job, req2(run.id, src, ['S4']), { signal: ac.signal })).rejects.toMatchObject({ name: 'IngestAbortedError' });
      expect(rec2.queries.filter((q) => q.client.applicationName === h.app)).toEqual([]);
    } finally { rec2.uninstall(); }
  });

  it('pausa entre execuções interrompida pelo sinal → IngestAbortedError(pause), sem nova execução', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    const ac = new AbortController();
    const rec = installPgRecorder();
    try {
      const t = Date.now();
      await expect(runTx2(h.deps, job, req2(run.id, src, ['W1']), { signal: ac.signal, random: () => { setTimeout(() => ac.abort(), 30); return 0.999; } }))
        .rejects.toMatchObject({ name: 'IngestAbortedError', where: 'pause' });
      expect(Date.now() - t).toBeLessThan(300 + 1000);
      expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TX2_RUN_FENCE_J_SQL)).toHaveLength(1);
    } finally { rec.uninstall(); }
    await lk.query('ROLLBACK');
  });
});

/** Adaptador de teste com páginas fixas de ids. */
class Pages implements MarketSourceAdapter {
  calls = 0;
  constructor(public code: string, public pages: string[][], public onFetch?: (n: number) => Promise<void> | void) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor === null ? 0 : Number(cursor);
    this.calls++;
    await this.onFetch?.(i);
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown): CandidateListing { return candidate(raw as string); }
}

/* ------------------------------------------------------------------------------------------------ módulo */
describe('Módulo (caminho J): sinal por página, posse perdida e abort pela TX-F (H5; antes, D-H4-3), métricas só com a run fechada', () => {
  const metricsOf = async (runId: string) => (await admin.query('SELECT count(*)::int AS n FROM market_run_metrics WHERE run_id = $1', [runId])).rows[0].n;
  const jobRuns = async (jobId: string) => (await admin.query('SELECT id, status, error_code, error_message FROM market_ingestion_runs WHERE job_id = $1', [jobId])).rows;

  // H5 (D-H5-5; SA §3.5 "abort por ctx.signal (auto-fence)" → TX-F `lease_lost`; com o motivo tipado de SIGTERM, `shutdown`): a run
  // é fechada pela TX-F (antes: ficava `running`), com métricas porque a TX-F fechou 1 linha (D-H5-6)
  it('abort entre páginas: a página seguinte não é buscada nem gravada; IngestAbortedError(page); run fechada pela TX-F pelo motivo do abort', async () => {
    const h = units();
    const s = await sourceRow();
    const a = new Pages(s.code, [['G1'], ['G2']]);
    registerAdapter(s.code, () => a); adapters.push(s.code);
    const job = await ownedJob();
    const ac = new AbortController();
    const base = createIngestPort(h.deps, job, { signal: ac.signal }).port;
    const port: JobIngestPort = { ...base, tx2: async (r) => { const x = await base.tx2(r); ac.abort(); return x; } };
    await expect(runSourceForJob(s.code, port, { signal: ac.signal })).rejects.toMatchObject({ name: 'IngestAbortedError', where: 'page' });
    expect(a.calls).toBe(1);
    expect(await listingIds(s.id)).toEqual(['G1']);
    const [run] = await jobRuns(job.jobId);
    expect(run).toMatchObject({ status: 'failed', error_code: 'lease_lost', error_message: expect.stringMatching(/^page: coleta interrompida pelo sinal do job \(page\)/) });
    expect(await metricsOf(run.id)).toBe(1);
    expect((await admin.query('SELECT coverage, created FROM market_run_metrics WHERE run_id = $1', [run.id])).rows).toEqual([{ coverage: 'incomplete', created: 1 }]);
    // motivo tipado de SIGTERM → shutdown
    const s2 = await sourceRow();
    const a2 = new Pages(s2.code, [['G3'], ['G4']]);
    registerAdapter(s2.code, () => a2); adapters.push(s2.code);
    const job2 = await ownedJob();
    const ac2 = new AbortController();
    const base2 = createIngestPort(h.deps, job2, { signal: ac2.signal }).port;
    const port2: JobIngestPort = { ...base2, tx2: async (r) => { const x = await base2.tx2(r); ac2.abort(new JobAbortReason('shutdown')); return x; } };
    await expect(runSourceForJob(s2.code, port2, { signal: ac2.signal })).rejects.toMatchObject({ name: 'IngestAbortedError', where: 'page' });
    expect((await jobRuns(job2.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'shutdown' });
  });

  it('posse perdida no meio da coleta: run liberada pela regra (a) não é sobrescrita (LeaseLostError, sem fail()); com o token trocado e a run ainda running, ela fica running', async () => {
    const h = units(); const other = units();
    for (const released of [true, false]) {
      const s = await sourceRow();
      const job = await ownedJob();
      const a = new Pages(s.code, [['H1'], ['H2']], async (i) => {
        if (i !== 1) return;
        await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]); // outra posse
        if (released) expect(await runTx0(other.deps, await ownedJob(), s.id)).toMatchObject({ kind: 'committed', leaseLost: 1 });
      });
      registerAdapter(s.code, () => a); adapters.push(s.code);
      await expect(runSourceForJob(s.code, createIngestPort(h.deps, job).port)).rejects.toMatchObject({ name: 'LeaseLostError', fence: released ? 'run' : 'token' });
      expect(await listingIds(s.id)).toEqual(['H1']);
      const [run] = await jobRuns(job.jobId);
      if (released) expect(run).toMatchObject({ status: 'failed', error_code: 'lease_lost', error_message: 'coleta interrompida: posse perdida' });
      else expect(run).toMatchObject({ status: 'running', error_code: null });
      expect(await metricsOf(run.id)).toBe(0);
    }
  });

  it('controle (exceção comum): falha de negócio no lote continua no fail() legado (error) até o H5', async () => {
    const h = units();
    const s = await sourceRow();
    const a = new Pages(s.code, [['C1']]);
    registerAdapter(s.code, () => a); adapters.push(s.code);
    await ctl(s.id, { failCode: 'P0001' });
    const job = await ownedJob();
    await expect(runSourceForJob(s.code, createIngestPort(h.deps, job).port)).rejects.toMatchObject({ code: 'P0001' });
    expect(await jobRuns(job.jobId)).toEqual([expect.objectContaining({ status: 'failed', error_code: 'error' })]);
  });
});

/* ------------------------------------------------------------------------------------------------ SIGTERM */
describe('SIGTERM com o lote real em curso (SA §9): sinal → lote desfeito, handler lança, liberação graceful (regra B); run fica para a regra (a)', () => {
  it('market.ingest real (handler registrado) pausado no lote; drain → nenhuma escrita do lote; job queued com attempts − 1', async () => {
    const PS = smallParams({ heartbeatSeconds: 1, leaseSeconds: 6, recoveryGraceSeconds: 1, selfFenceSeconds: 5,
      heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 6000 });
    const s = await sourceRow();
    const a = new Pages(s.code, [['Z1', 'Z2']]);
    registerAdapter(s.code, () => a); adapters.push(s.code);
    await ctl(s.id, { hold: true, holdAt: 'Z2' });
    const c = composedRuntime({ role: 'app', params: PS, shutdownGraceMs: 3000, maintenanceEveryMs: 60_000, handlers: (t) => (t === 'market.ingest' ? handlerFor('market.ingest') : undefined) });
    closers.push({ close: () => c.close() });
    c.rt.start();
    await expect.poll(() => c.rt.gate.inBootWindow(), { timeout: 15_000, interval: 50 }).toBe(false);
    await expect.poll(async () => { try { await c.rt.sweep.runOnce(); } catch { /* varredura em curso */ } return c.rt.gate.isOpen(); }, { timeout: 10_000, interval: 100 }).toBe(true);
    await expect.poll(() => c.rt.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
    const id = (await admin.query("INSERT INTO jobs (type, payload, run_at) VALUES ('market.ingest', $1, clock_timestamp()) RETURNING id", [JSON.stringify({ source: s.code })])).rows[0].id;
    expect(await waitsOn(c.app, 'PgSleep', 15_000)).toBe(true);
    const drained = c.rt.drain();
    await sleep(300);
    await releaseHold(s.id);
    await drained;
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, lease_token: null, last_error: 'liberado no encerramento' });
    expect(await listingIds(s.id)).toEqual([]);
    // H5 (D-H5-5; SA §9 passo 5, TG4-L): a run é fechada pela TX-F `shutdown` (uma execução) antes da liberação (antes: `running`)
    expect((await admin.query('SELECT status, error_code FROM market_ingestion_runs WHERE job_id = $1', [id])).rows).toEqual([{ status: 'failed', error_code: 'shutdown' }]);
    expect(c.cap.named('job.tx2_not_confirmed').map((e) => e.fields.cause)).toEqual(['aborted']);
    expect(c.cap.named('job.txf_closed').map((e) => [e.fields.rows, e.fields.single, e.fields.executions])).toEqual([[1, true, 1]]);
  }, 60_000);
});
