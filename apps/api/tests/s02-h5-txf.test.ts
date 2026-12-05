/**
 * S0.2 PR 4, H5.1 — TX-F isolada (SYSTEM_ARCHITECTURE §3.4, §3.5 e §9; decisões D-H5-1 e D-H5-4): corpo `run-close.ts` e
 * unidade `txf`, antes de qualquer uso no módulo. Estado persistido conferido em todos os casos.
 *
 * - TY5 (txf): abertura A e SET LOCAL LT/ST/IT/CC na instrução observada (o `UPDATE` com CAS da run, TY1–TY5); ordem R → J.
 * - CAS da run: grava `failed`, o código, a mensagem e os contadores só na run `running` do dono; nunca toca upload nem
 *   linhas brutas; idempotente (a segunda devolve 0); nunca sobrescreve um estado terminal (da TX3 ou da regra (a)) (TO9).
 * - Fence do job: zumbi com token trocado → `lost`, ROLLBACK, nada escrito, sem nova execução.
 * - Orçamento: `55P03` e `57014` contam (4 execuções; no SIGTERM, 1); resultado desconhecido → nova execução direta (a
 *   seguinte devolve 0 se a anterior confirmou, 1 se não); ociosidade além de IT (`25P03`) → nova execução.
 * - Caminho D (`job_id IS NULL`); porto: uma TX-F por posse; recusas com a TX3 confirmada e com o porto aberto no ciclo.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_PATH } from '../src/modules/market-radar/ingestion.direct.js';
import { IngestPortClosedError, JobAbortReason, abortCode, type RunCounters, type TxfRequest } from '../src/shared/ingest-port.js';
import { TXF_JOB_FENCE_SQL, TXF_RUN_CAS_J_SQL } from '../src/worker/bodies/run-close.js';
import { Containment } from '../src/worker/protocol/contention.js';
import { createIngestPort, runTx1, runTx3, runTxf, TXF_MAX_EXECUTIONS } from '../src/worker/protocol/units/ingest.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, uniq, type Session } from './helpers.js';
import { ManualClock } from './support/manual-clock.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { installObserver, serverDefaults, unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const touched: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
const C: RunCounters = { seen: 7, created: 3, updated: 2, priceChanges: 1, rejected: 1 };

beforeAll(async () => {
  admin = await adminClient();
  // gatilho de teste no UPDATE da run: atraso nas primeiras N execuções (57014 com ST curto)
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h5_ctl (run_id uuid PRIMARY KEY, sleep_s float8 NOT NULL DEFAULT 0, first_n int NOT NULL DEFAULT 0)');
  await admin.query('CREATE SEQUENCE IF NOT EXISTS public.tf_test_h5_seq');
  await admin.query('GRANT SELECT ON public.tf_test_h5_ctl TO PUBLIC');
  await admin.query('GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.tf_test_h5_seq TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h5_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h5_ctl WHERE run_id = OLD.id;
      IF FOUND AND c.sleep_s > 0 AND (c.first_n = 0 OR nextval('public.tf_test_h5_seq') <= c.first_n) THEN PERFORM pg_sleep(c.sleep_s); END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5_ctl ON public.market_ingestion_runs');
  await admin.query('CREATE TRIGGER tf_test_h5_ctl BEFORE UPDATE ON public.market_ingestion_runs FOR EACH ROW EXECUTE FUNCTION public.tf_test_h5_ctl()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5_ctl ON public.market_ingestion_runs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h5_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h5_ctl');
  await admin.query('DROP SEQUENCE IF EXISTS public.tf_test_h5_seq');
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id) AND NOT EXISTS (SELECT 1 FROM market_feed_uploads u WHERE u.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query("DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h5_ctl; SELECT setval('public.tf_test_h5_seq', 1, false)"); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of closers.splice(0).reverse()) await h.close();
});

let seq = 0;
async function sourceRow(): Promise<string> {
  const id = (await admin.query(`INSERT INTO market_sources (code, name, kind) VALUES ($1, 'S0.2 H5', 'api_provider') RETURNING id`, [`s02h5-${++seq}-${Date.now() % 1_000_000}`])).rows[0].id;
  touched.push(id);
  return id;
}
async function ownedJob(): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h5')
     RETURNING id, lease_token`)).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
async function jRun(h: UnitsHarness) {
  const job = await ownedJob();
  const r = await runTx1(h.deps, job, { sourceId: await sourceRow(), uploadId: null });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { job, run: r.run };
}
const req = (runId: string, over: Partial<TxfRequest> = {}): TxfRequest => ({ runId, code: 'error', message: 'tx2: falha de teste', counters: C, ...over });
const runRow = async (id: string) => (await admin.query(`SELECT status, error_code, error_message, seen_count, created_count, updated_count, price_changes, rejected_count,
  finished_at IS NOT NULL AS finished FROM market_ingestion_runs WHERE id = $1`, [id])).rows[0];
const lockClient = async () => { const c = await adminClient('tf_test_h5_lock'); extra.push(c); return c; };

/* ------------------------------------------------------------------------------------------------ TY5 */
describe('TY5 — txf: abertura A e SET LOCAL LT/ST/IT/CC na instrução observada (CAS da run); ordem R → J', () => {
  it('tfp1:, read committed, warning, LT/ST/IT/CC da unidade (≠ servidor); CAS e depois o fence do job', async () => {
    const h = units(P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 }));
    const sd = await serverDefaults(admin);
    const { job, run } = await jRun(h);
    const obs = installObserver((x) => x === TXF_RUN_CAS_J_SQL);
    try {
      expect(await runTxf(h.deps, job, req(run.id), { single: false })).toEqual({ kind: 'closed', rows: 1 });
      expect(obs.records).toHaveLength(1);
      expect(obs.records[0]).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', lt: '600ms', st: '7s', it: '6s', cc: '2s' });
      for (const k of ['lt', 'st', 'it', 'cc'] as const) expect(obs.records[0][k], k).not.toBe(sd[k]);
    } finally { obs.uninstall(); }
    const { job: j2, run: r2 } = await jRun(h);
    const rec = installPgRecorder();
    try {
      await runTxf(h.deps, j2, req(r2.id), { single: false });
      const mine = rec.queries.filter((q) => q.client.applicationName === h.app).map((q) => q.text);
      const i = mine.indexOf(TXF_RUN_CAS_J_SQL);
      expect(mine.slice(i, i + 3)).toEqual([TXF_RUN_CAS_J_SQL, TXF_JOB_FENCE_SQL, 'COMMIT']);
    } finally { rec.uninstall(); }
  });
});

/* ------------------------------------------------------------------------------------------------ CAS e fence */
describe('TX-F: CAS da run, fence do job, idempotência e conjunto fechado (TO9)', () => {
  it('fecha só a run running do dono: failed, código, mensagem, contadores, finished_at; a segunda devolve 0 e não sobrescreve', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    expect(await runTxf(h.deps, job, req(run.id, { code: 'timeout', message: 'tx2: canceling statement due to statement timeout' }), { single: false })).toEqual({ kind: 'closed', rows: 1 });
    expect(await runRow(run.id)).toEqual({ status: 'failed', error_code: 'timeout', error_message: 'tx2: canceling statement due to statement timeout',
      seen_count: 7, created_count: 3, updated_count: 2, price_changes: 1, rejected_count: 1, finished: true });
    expect(await runTxf(h.deps, job, req(run.id, { code: 'shutdown', counters: { ...C, seen: 99 } }), { single: false })).toEqual({ kind: 'closed', rows: 0 });
    expect(await runRow(run.id)).toMatchObject({ error_code: 'timeout', seen_count: 7 });
    expect(h.cap.named('job.txf_closed').map((e) => e.fields.rows)).toEqual([1, 0]);
  });

  it('nunca sobrescreve um estado terminal: run da TX3 (succeeded) e run liberada pela regra (a) (lease_lost)', async () => {
    const h = units();
    const a = await jRun(h);
    expect((await runTx3(h.deps, a.job, { runId: a.run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null, counters: C, upload: null, absences: null, retry: null })).state).toBe('confirmed');
    expect(await runTxf(h.deps, a.job, req(a.run.id), { single: false })).toEqual({ kind: 'closed', rows: 0 });
    expect(await runRow(a.run.id)).toMatchObject({ status: 'succeeded', error_code: null });
    const b = await jRun(h);
    await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'lease_lost', error_message = 'coleta interrompida: posse perdida', finished_at = clock_timestamp() WHERE id = $1", [b.run.id]);
    expect(await runTxf(h.deps, b.job, req(b.run.id, { code: 'error' }), { single: false })).toEqual({ kind: 'closed', rows: 0 });
    expect(await runRow(b.run.id)).toMatchObject({ status: 'failed', error_code: 'lease_lost', error_message: 'coleta interrompida: posse perdida', seen_count: 0 });
  });

  it('zumbi (token trocado, run ainda running) → fence do job com 0 linhas: lost, ROLLBACK do CAS, uma execução', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]);
    const rec = installPgRecorder();
    try {
      expect(await runTxf(h.deps, job, req(run.id), { single: false, random: ZERO })).toEqual({ kind: 'lost' });
      expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TXF_RUN_CAS_J_SQL)).toHaveLength(1);
    } finally { rec.uninstall(); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running', error_code: null, finished: false });
    expect(h.cap.named('job.txf_not_confirmed').map((e) => e.fields.cause)).toEqual(['job_fence']);
  });

  it('feed de arquivo: a TX-F nunca toca o upload nem as linhas brutas', async () => {
    const h = units();
    const adm: Session = await register('Admin H5');
    await makePlatformAdmin(adm.id);
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [['X1', 'car', 'Marca', 'Modelo X1', '2021', '2022', '45000', '8990050', 'sim'].join(',')])).uploadId as string;
    const job = await ownedJob();
    const r = await runTx1(h.deps, job, { sourceId: f.id, uploadId: up });
    if (r.kind !== 'created') throw new Error(r.kind);
    const rows0 = (await admin.query('SELECT count(*)::int AS n FROM market_feed_rows WHERE upload_id = $1', [up])).rows[0].n;
    expect(await runTxf(h.deps, job, req(r.run.id, { code: 'unavailable' }), { single: false })).toEqual({ kind: 'closed', rows: 1 });
    expect((await admin.query('SELECT status, run_id, ingested_at FROM market_feed_uploads WHERE id = $1', [up])).rows[0]).toEqual({ status: 'ready', run_id: r.run.id, ingested_at: null });
    expect((await admin.query('SELECT count(*)::int AS n FROM market_feed_rows WHERE upload_id = $1', [up])).rows[0].n).toBe(rows0);
    expect(await runRow(r.run.id)).toMatchObject({ status: 'failed', error_code: 'unavailable' });
    void uniq;
  });

  it('código fora do conjunto da TX-F (ex.: um da TX3) é recusado: nada escrito', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    const r = await runTxf(h.deps, job, req(run.id, { code: 'page_limit' as never }), { single: false });
    expect(r).toMatchObject({ kind: 'gave_up' });
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });
});

/* ------------------------------------------------------------------------------------------------ orçamento */
describe('Orçamento da TX-F (SA §3.4): 1 + 3; uma no SIGTERM; 55P03 e 57014 contam; resultado desconhecido → nova execução direta', () => {
  it('55P03 (run travada): 4 execuções e gave_up; no SIGTERM, 1; liberada depois da 1ª, a 2ª fecha', async () => {
    expect(TXF_MAX_EXECUTIONS).toBe(4);
    const h = units(P({ lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    const rec = installPgRecorder();
    try {
      expect(await runTxf(h.deps, job, req(run.id), { single: false, random: ZERO })).toEqual({ kind: 'gave_up', detail: 'budget:55P03' });
      expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TXF_RUN_CAS_J_SQL)).toHaveLength(4);
      const n0 = rec.queries.length;
      expect(await runTxf(h.deps, job, req(run.id, { code: 'shutdown' }), { single: true, random: ZERO })).toEqual({ kind: 'gave_up', detail: 'single:55P03' });
      expect(rec.queries.slice(n0).filter((q) => q.client.applicationName === h.app && q.text === TXF_RUN_CAS_J_SQL)).toHaveLength(1);
    } finally { rec.uninstall(); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    let n = 0;
    expect(await runTxf(h.deps, job, req(run.id), { single: false, random: () => { if (n++ === 0) void lk.query('ROLLBACK'); return 0.9; } })).toEqual({ kind: 'closed', rows: 1 });
  });

  it('57014 na TX-F conta (NA-12): repetida e fechada na 2ª execução; não confundir com o 57014 da TX2/TX3', async () => {
    const h = units(P({ statementTimeoutMs: 600, lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h);
    await admin.query('INSERT INTO public.tf_test_h5_ctl (run_id, sleep_s, first_n) VALUES ($1, 2, 1)', [run.id]);
    expect(await runTxf(h.deps, job, req(run.id), { single: false, random: ZERO })).toEqual({ kind: 'closed', rows: 1 });
    expect(h.cap.named('job.txf_closed').map((e) => e.fields.executions)).toEqual([2]);
    expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'error' });
  });

  for (const where of ['before', 'after'] as const) {
    it(`resultado desconhecido (conexão derrubada ${where === 'after' ? 'depois' : 'antes'} do COMMIT) → nova execução direta: ${where === 'after' ? '0 linhas (já tinha confirmado)' : '1 linha'}`, async () => {
      const st = { marked: new Set<number>(), dropped: false };
      const rules: ProxyRules = {
        onClientMessage: (conn, _m, text) => {
          if (text === TXF_RUN_CAS_J_SQL && !st.dropped) st.marked.add(conn.id);
          if (where === 'before' && text === 'COMMIT' && st.marked.has(conn.id) && !st.dropped) { st.dropped = true; return 'close'; }
          return 'pass';
        },
        onServerMessage: (conn, m, ctx) => {
          if (where === 'after' && ctx.pendingQuery === 'COMMIT' && st.marked.has(conn.id) && !st.dropped) { st.dropped = true; return 'close'; }
          return [m.bytes];
        },
      };
      const proxy = await startPgProxy(testDbTarget(), rules);
      closers.push({ close: () => proxy.close() });
      const h = units(P(), proxy);
      const { job, run } = await jRun(h);
      const rec = installPgRecorder();
      try {
        expect(await runTxf(h.deps, job, req(run.id), { single: false, random: ZERO })).toEqual({ kind: 'closed', rows: where === 'after' ? 0 : 1 });
        expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TXF_RUN_CAS_J_SQL)).toHaveLength(2);
      } finally { rec.uninstall(); }
      expect(st.dropped).toBe(true);
      expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'error', seen_count: 7 });
    });
  }

  it('TY5 (txf): ociosidade além de IT entre o CAS e o fence do job → 25P03, resultado desconhecido, nova execução fecha', async () => {
    let hold = true;
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, t) => { if (t === TXF_JOB_FENCE_SQL && hold) { hold = false; await sleep(4500); } return 'pass' as const; } });
    closers.push({ close: () => proxy.close() });
    const h = units(P({ idleInTxTimeoutMs: 3000, statementTimeoutMs: 10_000 }), proxy);
    const { job, run } = await jRun(units());
    expect(await runTxf(h.deps, job, req(run.id), { single: false, random: ZERO })).toEqual({ kind: 'closed', rows: 1 });
    expect(h.cap.named('job.txf_closed').map((e) => e.fields.executions)).toEqual([2]);
    expect(await runRow(run.id)).toMatchObject({ status: 'failed' });
  }, 30_000);
});

/* ------------------------------------------------------------------------------------------------ caminho D e porto */
describe('TX-F no caminho D e no porto (D-H5-1): uma TX-F por posse; recusas', () => {
  it('caminho D: CAS job_id IS NULL; não alcança run do caminho J', async () => {
    const h = units();
    const d = (await admin.query('INSERT INTO market_ingestion_runs (source_id) VALUES ($1) RETURNING id', [await sourceRow()])).rows[0].id;
    expect(await DIRECT_PATH.txf(req(d, { code: 'unavailable' }))).toEqual({ kind: 'closed', rows: 1 });
    expect(await runRow(d)).toMatchObject({ status: 'failed', error_code: 'unavailable' });
    const { run } = await jRun(h);
    expect(await DIRECT_PATH.txf(req(run.id))).toEqual({ kind: 'closed', rows: 0 });
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    DIRECT_PATH.report(C);
  });

  it('porto: a 2ª TX-F devolve o desfecho da 1ª sem executar; closeRun só com o porto fechado, sem TX-F anterior e com run criada', async () => {
    const h = units();
    const job = await ownedJob();
    const ctl = createIngestPort(h.deps, job);
    // sem run: nada a fechar
    ctl.close();
    expect(await ctl.closeRun('shutdown', 'x')).toEqual({ kind: 'skipped', reason: 'no_run' });
    const ctl2 = createIngestPort(h.deps, job);
    expect(await ctl2.closeRun('shutdown', 'x')).toEqual({ kind: 'skipped', reason: 'port_open' });
    const r = await ctl2.port.tx1({ sourceId: await sourceRow(), uploadId: null });
    if (r.kind !== 'created') throw new Error(r.kind);
    ctl2.port.report(C);
    const rec = installPgRecorder();
    try {
      expect(await ctl2.port.txf(req(r.run.id))).toEqual({ kind: 'closed', rows: 1 });
      expect(await ctl2.port.txf(req(r.run.id, { code: 'timeout' }))).toEqual({ kind: 'closed', rows: 1 });
      expect(rec.queries.filter((q) => q.text === TXF_RUN_CAS_J_SQL)).toHaveLength(1);
    } finally { rec.uninstall(); }
    expect(ctl2.txfState()).toEqual({ kind: 'closed', rows: 1 });
    ctl2.close();
    expect(await ctl2.closeRun('shutdown', 'x')).toEqual({ kind: 'skipped', reason: 'txf_done' });
    await expect(ctl2.port.txf(req(r.run.id))).rejects.toBeInstanceOf(IngestPortClosedError);
    expect(await runRow(r.run.id)).toMatchObject({ error_code: 'error' });
  });

  it('porto: closeRun fecha com os contadores publicados (uma execução) e respeita a TX3 confirmada; TX-F recusada depois da TX3', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const job = await ownedJob();
    const ctl = createIngestPort(h.deps, job);
    const r = await ctl.port.tx1({ sourceId: await sourceRow(), uploadId: null });
    if (r.kind !== 'created') throw new Error(r.kind);
    ctl.port.report({ seen: 4, created: 4, updated: 0, priceChanges: 0, rejected: 0 });
    ctl.close();
    expect(await ctl.closeRun('shutdown', 'ciclo: SG vencido')).toEqual({ kind: 'closed', rows: 1 });
    expect(await runRow(r.run.id)).toMatchObject({ status: 'failed', error_code: 'shutdown', error_message: 'ciclo: SG vencido', seen_count: 4, created_count: 4 });
    // TX3 confirmada: o porto recusa a TX-F e o ciclo não a executa
    const job2 = await ownedJob();
    const c3 = createIngestPort(h.deps, job2);
    const r3 = await c3.port.tx1({ sourceId: await sourceRow(), uploadId: null });
    if (r3.kind !== 'created') throw new Error(r3.kind);
    await c3.port.tx3({ runId: r3.run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null, counters: C, upload: null, absences: null, retry: null });
    await expect(c3.port.txf(req(r3.run.id))).rejects.toMatchObject({ reason: 'tx3_confirmed' });
    c3.close();
    expect(await c3.closeRun('shutdown', 'x')).toEqual({ kind: 'skipped', reason: 'tx3_confirmed' });
    expect(await runRow(r3.run.id)).toMatchObject({ status: 'succeeded' });
    // SIGTERM (motivo tipado ou encerramento pedido): uma execução
    const lk = await lockClient();
    const job4 = await ownedJob();
    const ac = new AbortController(); ac.abort(new JobAbortReason('shutdown'));
    expect(abortCode(ac.signal)).toBe('shutdown');
    const c4 = createIngestPort(h.deps, job4, { signal: ac.signal, random: ZERO });
    const r4 = await c4.port.tx1({ sourceId: await sourceRow(), uploadId: null });
    if (r4.kind !== 'created') throw new Error(r4.kind);
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [r4.run.id]);
    expect(await c4.port.txf(req(r4.run.id, { code: 'error' }))).toEqual({ kind: 'gave_up', detail: 'single:55P03' });
    await lk.query('ROLLBACK');
    const job5 = await ownedJob();
    const c5 = createIngestPort(h.deps, job5, { stopping: () => true, random: ZERO });
    const r5 = await c5.port.tx1({ sourceId: await sourceRow(), uploadId: null });
    if (r5.kind !== 'created') throw new Error(r5.kind);
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [r5.run.id]);
    expect(await c5.port.txf(req(r5.run.id))).toEqual({ kind: 'gave_up', detail: 'single:55P03' });
    await lk.query('ROLLBACK');
    // sem motivo tipado: lease_lost (abort por auto-fence, SA §3.5); o primeiro motivo vale
    const ac2 = new AbortController(); ac2.abort(); ac2.abort(new JobAbortReason('shutdown'));
    expect(abortCode(ac2.signal)).toBe('lease_lost');
    expect(abortCode(undefined)).toBe('lease_lost');
  });
});

/* ------------------------------------------------------------------------------------------------ D1 (SIGTERM durante a TX-F) */
/**
 * D1: uma TX-F iniciada antes do SIGTERM conclui a execução em curso, mas nenhuma execução nova começa depois do pedido (nem
 * depois da pausa). Sem `sleep` arbitrário: o pedido de encerramento é ligado (a) durante a espera de lock da 1ª execução,
 * observada em `pg_stat_activity`; (b) dentro do aleatório da pausa, chamado exatamente quando a pausa começa; (c) no
 * instante em que o proxy derruba a conexão. Tudo pelo porto, com o `stopping` real do runtime (`IngestPortOptions`).
 */
describe('D1 — SIGTERM durante uma TX-F de várias execuções: nenhuma execução nova depois do pedido', () => {
  const lockWaits = async (app: string) => (await admin.query(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [app])).rows[0].n;
  const casCount = (rec: ReturnType<typeof installPgRecorder>, app: string) => rec.queries.filter((q) => q.client.applicationName === app && q.text === TXF_RUN_CAS_J_SQL).length;

  it('SIGTERM antes da primeira execução: a TX-F do passo 5 tem uma única execução (SA §9) e nenhuma nova', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    const ctl = createIngestPort(h.deps, job, { random: ZERO, stopping: () => true });
    const rec = installPgRecorder();
    try {
      expect(await ctl.port.txf(req(run.id))).toEqual({ kind: 'gave_up', detail: 'single:55P03' });
      expect(casCount(rec, h.app)).toBe(1);
    } finally { rec.uninstall(); await lk.query('ROLLBACK'); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });

  it('SIGTERM durante a 1ª execução (espera de lock): ela termina (55P03); nenhuma 2ª execução; nada escrito', async () => {
    const h = units(P({ lockTimeoutMs: 1500, statementTimeoutMs: 10_000 }));
    const { job, run } = await jRun(h);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    let stopping = false;
    let pauses = 0;
    const ctl = createIngestPort(h.deps, job, { random: () => { pauses++; return 0; }, stopping: () => stopping });
    const rec = installPgRecorder();
    try {
      const p = ctl.port.txf(req(run.id)); // começa sem encerramento: orçamento de 4
      await expect.poll(() => lockWaits(h.app), { timeout: 5000, interval: 25 }).toBe(1);
      stopping = true;
      expect(await p).toEqual({ kind: 'gave_up', detail: 'shutdown:55P03' });
      expect(casCount(rec, h.app)).toBe(1);
      expect(pauses).toBe(0); // pedido antes da pausa: nem pausa
    } finally { rec.uninstall(); await lk.query('ROLLBACK'); }
    expect(h.cap.named('job.txf_not_confirmed').map((e) => [e.fields.single, e.fields.executions, e.fields.cause])).toEqual([[false, 1, 'shutdown:55P03']]);
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });

  it('SIGTERM durante a 1ª execução que acaba confirmando: o resultado conhecido é preservado (closed, 1 linha)', async () => {
    const h = units(P({ lockTimeoutMs: 5000, statementTimeoutMs: 10_000 }));
    const { job, run } = await jRun(h);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    let stopping = false;
    const ctl = createIngestPort(h.deps, job, { random: ZERO, stopping: () => stopping });
    const p = ctl.port.txf(req(run.id));
    await expect.poll(() => lockWaits(h.app), { timeout: 5000, interval: 25 }).toBe(1);
    stopping = true;
    await lk.query('ROLLBACK'); // a execução em curso segue e confirma
    expect(await p).toEqual({ kind: 'closed', rows: 1 });
    expect(ctl.txfState()).toEqual({ kind: 'closed', rows: 1 });
    expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'error', seen_count: 7 });
  });

  it('SIGTERM durante a pausa entre execuções: a pausa termina sem iniciar a 2ª execução', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    let stopping = false;
    let pauses = 0;
    // o aleatório é chamado no início da pausa: o pedido chega ali; pausa real > 0 (0,5 × 250 ms)
    const ctl = createIngestPort(h.deps, job, { random: () => { pauses++; stopping = true; return 0.5; }, stopping: () => stopping });
    const rec = installPgRecorder();
    try {
      expect(await ctl.port.txf(req(run.id))).toEqual({ kind: 'gave_up', detail: 'shutdown:55P03' });
      expect(pauses).toBe(1);
      expect(casCount(rec, h.app)).toBe(1);
    } finally { rec.uninstall(); await lk.query('ROLLBACK'); }
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });

  it('SIGTERM no resultado desconhecido da 1ª execução: sem nova execução direta (run fica para a regra (a))', async () => {
    let stopping = false;
    const st = { marked: new Set<number>(), dropped: false };
    const proxy = await startPgProxy(testDbTarget(), {
      onClientMessage: (conn, _m, text) => {
        if (text === TXF_RUN_CAS_J_SQL && !st.dropped) st.marked.add(conn.id);
        if (text === 'COMMIT' && st.marked.has(conn.id) && !st.dropped) { st.dropped = true; stopping = true; return 'close'; }
        return 'pass';
      },
    });
    closers.push({ close: () => proxy.close() });
    const h = units(P(), proxy);
    const { job, run } = await jRun(h);
    const ctl = createIngestPort(h.deps, job, { random: ZERO, stopping: () => stopping });
    const rec = installPgRecorder();
    try {
      const r = await ctl.port.txf(req(run.id));
      expect(r.kind).toBe('gave_up');
      expect((r as { detail: string }).detail).toMatch(/^shutdown:unknown:/);
      expect(casCount(rec, h.app)).toBe(1);
    } finally { rec.uninstall(); }
    expect(st.dropped).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ status: 'running' }); // COMMIT nunca chegou ao servidor
  });

  it('sem SIGTERM (stopping falso o tempo todo): orçamento normal de 4 execuções', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    let asked = 0;
    const ctl = createIngestPort(h.deps, job, { random: ZERO, stopping: () => { asked++; return false; } });
    const rec = installPgRecorder();
    try {
      expect(await ctl.port.txf(req(run.id))).toEqual({ kind: 'gave_up', detail: 'budget:55P03' });
      expect(casCount(rec, h.app)).toBe(4);
      expect(asked).toBeGreaterThanOrEqual(6); // consultado antes e depois de cada uma das 3 pausas
    } finally { rec.uninstall(); await lk.query('ROLLBACK'); }
  });
});
