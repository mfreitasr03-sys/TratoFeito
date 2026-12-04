/**
 * S0.2 PR 4, H3 — TX3 atômica, CAS da run, releitura NV9 e conclusão depois da TX3 mesmo com SIGTERM
 * (SYSTEM_ARCHITECTURE §3.3, §3.4, §3.5, §5.4 e §9; decisões D-H3-1 a D-H3-4). Estado persistido conferido em todos os
 * casos (runs, jobs, uploads, linhas brutas, anúncios, fila).
 *
 * - TY5 (tx3): abertura A e SET LOCAL LT/ST/IT/CC na instrução (1).
 * - TA1: falha injetada no meio da TX3 (gatilho de teste no `UPDATE` da run) → nada persiste.
 * - TA2/TQ5: zumbi não finaliza (fence do job; run liberada por outro → releitura (iii)); TX3 já confirmada nunca é
 *   refeita (segunda chamada → releitura (i), ausências uma vez só).
 * - TA3: zumbi não marca nem apaga o upload.
 * - TA5: retry do `rate_limited` só com o CAS da run (mesma chave de deduplicação de sempre).
 * - TQ5/TZ5: resultado desconhecido depois do `COMMIT` (releitura (i)), antes dele (releitura (ii) e nova execução) e
 *   com releitura impossível (`indeterminate`, nada escrito).
 * - Orçamento D-H3-1: `55P03` conta (4 execuções, pausa D4-7 provisória), `57014` não conta, pausa interrompida pelo
 *   `ctx.signal`.
 * - D-H3-4 (TG6/TZ5): SIGTERM depois da TX3 confirmada → conclusão (handler lançou ou não retornou em SG), nunca
 *   liberação; SIGTERM com a TX3 em voo no fim de SG → o ciclo espera a unidade e decide pelo resultado dela (confirmou →
 *   conclusão; desfez → liberação graceful); TX3 indeterminada → nenhuma escrita final.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ hookTimeout: 60_000 });
import { pool } from '../src/db/pool.js';
import { runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import { RateLimitedError, type CandidateListing, type MarketSourceAdapter, type Page } from '../src/modules/market-radar/sources/types.js';
import { IngestPortClosedError, Tx3NotConfirmedError, type Tx3Request } from '../src/shared/ingest-port.js';
import { TX3_REREAD_SQL, TX3_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-finalize.js';
import type { RuntimeHandler } from '../src/worker/protocol/runtime/job-cycle.js';
import { createIngestPort, runTx1, runTx3, tx3PauseMs, TX3_MAX_EXECUTIONS } from '../src/worker/protocol/units/ingest.js';
import { REVOKE_COMPLETE_SQL, REVOKE_FAIL_SQL, REVOKE_GRACEFUL_SQL } from '../src/worker/protocol/units/sql.js';
import { Containment } from '../src/worker/protocol/contention.js';
import { ManualClock } from './support/manual-clock.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, uniq, type Session } from './helpers.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { composedRuntime, type Composed } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { insertJob, installObserver, jobRow, serverDefaults, unitsHarness, type UnitsHarness } from './support/units-harness.js';

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
/** Harness das unidades; com `proxy`, a contenção real do COMMIT órfão (como no TL6) libera o canal para a releitura. */
const units = (params = P(), proxy?: PgProxy) => {
  let containment: Containment | undefined;
  const h = unitsHarness({ params, proxy, contain: (s) => { void containment!.start(s); } });
  containment = new Containment({ config: h.config, params: h.params, orphans: h.orphans, events: h.cap.events, diag: h.diag, autotestPassed: () => true, timers: new ManualClock().timers });
  closers.push(h);
  return h;
};
const ZERO = () => 0; // pausa D4-7 nula nos testes do orçamento

beforeAll(async () => {
  admin = await adminClient();
  // gatilho de teste: atraso e/ou falha no UPDATE da run indicada (TA1, 57014, TX3 em voo no fim de SG)
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h3_ctl (run_id uuid PRIMARY KEY, sleep_s float8 NOT NULL DEFAULT 0, fail boolean NOT NULL DEFAULT false)');
  await admin.query('GRANT SELECT ON public.tf_test_h3_ctl TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h3_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h3_ctl WHERE run_id = OLD.id;
      IF FOUND THEN
        IF c.sleep_s > 0 THEN PERFORM pg_sleep(c.sleep_s); END IF;
        -- só a escrita da TX3 falha (estados da TX3); o fechamento pela TX-F (H5: códigos error, unavailable, timeout, lease_lost,
        -- shutdown; antes, o fail() com error) passa, para que o fechamento depois da TX3 desfeita seja observável
        IF c.fail AND NEW.error_code IS DISTINCT FROM 'error' AND (NEW.error_code IS NULL OR NEW.error_code NOT IN ('unavailable','timeout','lease_lost','shutdown')) THEN
          RAISE EXCEPTION 'falha injetada na TX3 (teste)';
        END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h3_ctl ON public.market_ingestion_runs');
  await admin.query('CREATE TRIGGER tf_test_h3_ctl BEFORE UPDATE ON public.market_ingestion_runs FOR EACH ROW EXECUTE FUNCTION public.tf_test_h3_ctl()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h3_ctl ON public.market_ingestion_runs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h3_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h3_ctl');
  // nada de run running nem de run J para as suítes seguintes (manutenção conta órfãs; o TJ apaga runs com job_id)
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h3_ctl'); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of closers.splice(0).reverse()) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

/* ------------------------------------------------------------------------------------------------ fixtures */
let seq = 0;
async function sourceRow(runnable = false): Promise<{ id: string; code: string }> {
  const code = `s02h3-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H3', 'partner_feed', $2, 'contrato sintético de teste', $3, $4) RETURNING id`,
    [code, runnable ? 'approved' : 'unverified', JSON.stringify({ store: runnable, display: true, aggregate: true, redistribute: false }), runnable])).rows[0].id;
  touched.push(id);
  return { id, code };
}
async function ownedJob(): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h3')
     RETURNING id, lease_token`)).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
const runRow = async (id: string) => (await admin.query('SELECT status, error_code, error_message, complete, seen_count, job_id, job_lease_token FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];
const uploadRow = async (id: string) => (await admin.query('SELECT status, run_id, ingested_at, error_message FROM market_feed_uploads WHERE id = $1', [id])).rows[0];
const feedRows = async (uploadId: string) => Number((await admin.query('SELECT count(*) AS n FROM market_feed_rows WHERE upload_id = $1', [uploadId])).rows[0].n);
const listings = async (src: string) => (await admin.query('SELECT external_id, observed_status, missed_runs, updated_at FROM market_listings WHERE source_id = $1 ORDER BY external_id', [src])).rows;
const retryJobs = async (code: string) => (await admin.query("SELECT id, dedup_key, run_at FROM jobs WHERE dedup_key = $1", [`market.ingest:${code}:retry`])).rows;
const ctl = (runId: string, o: { sleepS?: number; fail?: boolean }) =>
  admin.query('INSERT INTO public.tf_test_h3_ctl (run_id, sleep_s, fail) VALUES ($1, $2, $3)', [runId, o.sleepS ?? 0, o.fail ?? false]);
const COUNTERS = { seen: 3, created: 2, updated: 1, priceChanges: 0, rejected: 0 };
const req = (runId: string, over: Partial<Tx3Request> = {}): Tx3Request => ({ runId, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
  counters: COUNTERS, upload: null, absences: null, retry: null, ...over });

/** Run J `running` criada pela TX1 de verdade (fonte não arquivo). */
async function jRun(h: UnitsHarness, src: string) {
  const job = await ownedJob();
  const r = await runTx1(h.deps, job, { sourceId: src, uploadId: null });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { job, run: r.run };
}

class Fake implements MarketSourceAdapter {
  items: Partial<CandidateListing>[] = [];
  constructor(public code: string) {}
  async fetchPage(): Promise<Page> { return { items: this.items, nextCursor: null }; }
  normalize(raw: unknown): CandidateListing {
    return { category: 'car', brand: 'Marca H3', model: 'Modelo H3', version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000,
      fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...(raw as Partial<CandidateListing>) } as CandidateListing;
  }
}
/** Fonte não arquivo com um anúncio observado (coleta D anterior): a TX3 com ausências soma 1 em `missed_runs`. */
async function sourceWithListing() {
  const s = await sourceRow(true);
  const a = new Fake(s.code);
  registerAdapter(s.code, () => a); adapters.push(s.code);
  a.items = [{ externalId: 'A1' } as Partial<CandidateListing>];
  await runSource(s.code);
  await admin.query("UPDATE market_listings SET last_seen_at = last_seen_at - interval '1 minute' WHERE source_id = $1", [s.id]);
  return s;
}
const absencesOf = async (src: string, startedAt: Date) => ({ sourceId: src, startedAt, threshold: 5 });

let adm: Session;
const feedRow = (id: string) => [id, 'car', 'Marca Feed', `Modelo ${id}`, '2021', '2022', '45000', '8990050', 'sim'].join(',');
async function feedRun(h: UnitsHarness) {
  if (!adm) { adm = await register('Admin H3'); await makePlatformAdmin(adm.id); }
  const f = await makeFeedSource(adm); touched.push(f.id);
  const up = (await send(adm, f.id, [feedRow(uniq('F'))])).uploadId as string;
  const job = await ownedJob();
  const r = await runTx1(h.deps, job, { sourceId: f.id, uploadId: up });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { f, up, job, run: r.run };
}

/* ------------------------------------------------------------------------------------------------ TY5 */
describe('TY5 — tx3: abertura A e SET LOCAL LT, ST, IT e CC da tabela da §3.4 na instrução (1)', () => {
  it('tfp1:, read committed, warning, LT/ST/IT/CC da unidade (≠ servidor); confirmada pelo COMMIT', async () => {
    const h = units(P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 }));
    const sd = await serverDefaults(admin);
    const { job, run } = await jRun(h, (await sourceRow()).id);
    const obs = installObserver((x) => x === TX3_RUN_FENCE_J_SQL);
    try {
      expect(await runTx3(h.deps, job, req(run.id))).toEqual({ state: 'confirmed', via: 'committed', executions: 1 });
      expect(obs.records).toHaveLength(1);
      expect(obs.records[0]).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', lt: '600ms', st: '7s', it: '6s', cc: '2s' });
      for (const k of ['lt', 'st', 'it', 'cc'] as const) expect(obs.records[0][k], k).not.toBe(sd[k]);
    } finally { obs.uninstall(); }
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', error_code: null, complete: false, seen_count: 3, job_id: job.jobId, job_lease_token: job.token });
  });
});

/* ------------------------------------------------------------------------------------------------ TA1–TA5 */
describe('TX3 atômica e CAS da run', () => {
  it('TA1: falha injetada no UPDATE da run (depois do upload, das linhas e das ausências) → nada persiste; erro não contável, uma execução', async () => {
    const h = units();
    // feed de arquivo
    const fr = await feedRun(h);
    const rows0 = await feedRows(fr.up);
    expect(rows0).toBeGreaterThan(0);
    await ctl(fr.run.id, { fail: true });
    const r1 = await runTx3(h.deps, fr.job, req(fr.run.id, { upload: { id: fr.up, ingested: true } }));
    expect(r1).toMatchObject({ state: 'not_confirmed', executions: 1, detail: 'P0001' });
    expect(await uploadRow(fr.up)).toMatchObject({ status: 'ready', run_id: fr.run.id, ingested_at: null });
    expect(await feedRows(fr.up)).toBe(rows0);
    expect(await runRow(fr.run.id)).toMatchObject({ status: 'running', error_code: null });
    // fonte não arquivo com ausências
    const s = await sourceWithListing();
    const l0 = await listings(s.id);
    const nr = await jRun(h, s.id);
    await ctl(nr.run.id, { fail: true });
    expect((await runTx3(h.deps, nr.job, req(nr.run.id, { complete: true, absences: await absencesOf(s.id, nr.run.started_at) }))).state).toBe('not_confirmed');
    expect(await listings(s.id)).toEqual(l0);
    expect(await runRow(nr.run.id)).toMatchObject({ status: 'running' });
    // controle positivo: sem a falha, a mesma TX3 grava tudo junto
    await admin.query('DELETE FROM public.tf_test_h3_ctl');
    expect((await runTx3(h.deps, nr.job, req(nr.run.id, { complete: true, absences: await absencesOf(s.id, nr.run.started_at) }))).state).toBe('confirmed');
    expect((await listings(s.id))[0].missed_runs).toBe(l0[0].missed_runs + 1);
    expect(await runRow(nr.run.id)).toMatchObject({ status: 'succeeded', complete: true });
  });

  it('TA2/TQ5: TX3 já confirmada nunca é refeita (2ª chamada → releitura (i), sem escrita); ausências contadas uma vez', async () => {
    const h = units();
    const s = await sourceWithListing();
    const l0 = await listings(s.id);
    const { job, run } = await jRun(h, s.id);
    const r = req(run.id, { complete: true, absences: await absencesOf(s.id, run.started_at) });
    expect(await runTx3(h.deps, job, r)).toEqual({ state: 'confirmed', via: 'committed', executions: 1 });
    const l1 = await listings(s.id);
    expect(l1[0].missed_runs).toBe(l0[0].missed_runs + 1);
    expect(await runTx3(h.deps, job, req(run.id, { ...r, counters: { ...COUNTERS, seen: 99 } }))).toEqual({ state: 'confirmed', via: 'reread', executions: 1 });
    expect(await listings(s.id)).toEqual(l1);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', seen_count: 3 });
  });

  it('TA2: zumbi não finaliza — job revogado e reivindicado de novo (fence do job) → lost; run liberada por outro → releitura (iii) → lost; marca d\'água inalterada', async () => {
    const h = units();
    const src = (await sourceRow()).id;
    const watermark = async () => (await admin.query("SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1 AND status = 'succeeded'", [src])).rows[0].n;
    const { job, run } = await jRun(h, src);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]); // outra posse
    expect(await runTx3(h.deps, job, req(run.id))).toMatchObject({ state: 'lost', detail: 'job_fence', executions: 1 });
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    // a run foi liberada pela regra (a) (outro processo): fence (1) com 0 linhas → releitura → (iii)
    await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'lease_lost', finished_at = clock_timestamp() WHERE id = $1", [run.id]);
    expect(await runTx3(h.deps, job, req(run.id))).toMatchObject({ state: 'lost', detail: 'reread' });
    expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'lease_lost', seen_count: 0 });
    expect(await watermark()).toBe(0);
  });

  it('TA3: zumbi não marca nem apaga o upload (sucesso e desfecho de negócio)', async () => {
    const h = units();
    for (const ingested of [true, false]) {
      const fr = await feedRun(h);
      const rows0 = await feedRows(fr.up);
      await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [fr.job.jobId]);
      const r = await runTx3(h.deps, fr.job, req(fr.run.id, ingested ? { upload: { id: fr.up, ingested } }
        : { status: 'failed', errorCode: 'all_rejected', errorMessage: 'todos rejeitados', upload: { id: fr.up, ingested } }));
      expect(r.state).toBe('lost');
      expect(await uploadRow(fr.up)).toMatchObject({ status: 'ready', ingested_at: null, error_message: null });
      expect(await feedRows(fr.up)).toBe(rows0);
    }
  });

  it('feed de arquivo: sucesso → upload ingested (+ ingested_at) e linhas apagadas; desfecho de negócio → upload failed com a mensagem da run', async () => {
    const h = units();
    const a = await feedRun(h);
    expect((await runTx3(h.deps, a.job, req(a.run.id, { upload: { id: a.up, ingested: true } }))).state).toBe('confirmed');
    expect(await uploadRow(a.up)).toMatchObject({ status: 'ingested', run_id: a.run.id });
    expect((await uploadRow(a.up)).ingested_at).not.toBeNull();
    expect(await feedRows(a.up)).toBe(0);
    const b = await feedRun(h);
    expect((await runTx3(h.deps, b.job, req(b.run.id, { status: 'partial', errorCode: 'page_limit', upload: { id: b.up, ingested: false } }))).state).toBe('confirmed');
    expect(await uploadRow(b.up)).toMatchObject({ status: 'failed', ingested_at: null, error_message: 'coleta não concluída' });
    expect(await feedRows(b.up)).toBe(0);
    expect(await runRow(b.run.id)).toMatchObject({ status: 'partial', error_code: 'page_limit' });
  });

  it('TA5: retry do rate_limited só com o CAS da run (mesma chave de deduplicação); zumbi não enfileira', async () => {
    const h = units();
    const s = await sourceRow();
    const { job, run } = await jRun(h, s.id);
    const runAt = new Date(Date.now() + 120_000);
    const retry = { type: 'market.ingest', payload: { source: s.code }, runAt, dedupKey: `market.ingest:${s.code}:retry` };
    expect((await runTx3(h.deps, job, req(run.id, { status: 'partial', errorCode: 'rate_limited', errorMessage: 'limite da fonte', retry }))).state).toBe('confirmed');
    const q = await retryJobs(s.code);
    expect(q).toHaveLength(1);
    expect(Math.abs((q[0].run_at as Date).getTime() - runAt.getTime())).toBeLessThan(1000);
    expect(await runRow(run.id)).toMatchObject({ status: 'partial', error_code: 'rate_limited', error_message: 'limite da fonte' });
    // zumbi: nenhuma run fechada, nenhum retry enfileirado
    const s2 = await sourceRow();
    const z = await jRun(h, s2.id);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [z.job.jobId]);
    expect((await runTx3(h.deps, z.job, req(z.run.id, { status: 'partial', errorCode: 'rate_limited', errorMessage: 'x',
      retry: { ...retry, payload: { source: s2.code }, dedupKey: `market.ingest:${s2.code}:retry` } }))).state).toBe('lost');
    expect(await retryJobs(s2.code)).toEqual([]);
  });
});

describe('TX3 no módulo (caminho D, mesmo corpo): CAS do upload e TX3 não confirmada sem o fail() genérico', () => {
  it('upload que deixou de estar ready antes da TX3 → CAS com 0 linhas → nada persiste', async () => {
    const h = units();
    const fr = await feedRun(h);
    await admin.query("UPDATE market_feed_uploads SET status = 'failed' WHERE id = $1", [fr.up]);
    expect(await runTx3(h.deps, fr.job, req(fr.run.id, { upload: { id: fr.up, ingested: true } }))).toMatchObject({ state: 'not_confirmed', executions: 1 });
    expect(await runRow(fr.run.id)).toMatchObject({ status: 'running' });
    expect(await feedRows(fr.up)).toBeGreaterThan(0);
  });

  // H5 (D-H5-4/D-H5-5; SA §3.4, tabela: TX3 não confirmada → TX-F com `error`): a run é fechada pela TX-F D (antes: ficava `running`);
  // nunca com um código da TX3, sem retry enfileirado (o enqueue é só da TX3 confirmada)
  it('runSource (D): TX3 que falha no sucesso e no rate_limited → lança; run fechada pela TX-F (error), nenhum retry enfileirado', async () => {
    const s = await sourceRow(true);
    const a = new Fake(s.code);
    registerAdapter(s.code, () => a); adapters.push(s.code);
    a.items = [{ externalId: 'B1' } as Partial<CandidateListing>];
    const failNext = async () => { await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h3_arm() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO public.tf_test_h3_ctl (run_id, fail) VALUES (NEW.id, true); RETURN NEW; END $$`);
      await admin.query('DROP TRIGGER IF EXISTS tf_test_h3_arm ON public.market_ingestion_runs');
      await admin.query(`CREATE TRIGGER tf_test_h3_arm AFTER INSERT ON public.market_ingestion_runs FOR EACH ROW WHEN (NEW.source_id = '${s.id}') EXECUTE FUNCTION public.tf_test_h3_arm()`); };
    await admin.query('GRANT INSERT ON public.tf_test_h3_ctl TO PUBLIC');
    await failNext();
    try {
      await expect(runSource(s.code)).rejects.toThrow(/falha injetada na TX3/);
      const runs1 = (await admin.query('SELECT status, error_code, error_message FROM market_ingestion_runs WHERE source_id = $1', [s.id])).rows;
      expect(runs1).toEqual([{ status: 'failed', error_code: 'error', error_message: expect.stringMatching(/^tx3: falha injetada na TX3/) }]);
      await admin.query('DELETE FROM public.tf_test_h3_ctl');
      a.fetchPage = async () => { throw new RateLimitedError(60, 'limite da fonte'); };
      await expect(runSource(s.code)).rejects.toThrow(/falha injetada na TX3/);
      expect((await admin.query("SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1 AND status = 'running'", [s.id])).rows[0].n).toBe(0);
      expect((await admin.query("SELECT status, error_code FROM market_ingestion_runs WHERE source_id = $1 ORDER BY started_at", [s.id])).rows)
        .toEqual([{ status: 'failed', error_code: 'error' }, { status: 'failed', error_code: 'error' }]);
      expect(await retryJobs(s.code)).toEqual([]);
    } finally {
      await admin.query('DROP TRIGGER IF EXISTS tf_test_h3_arm ON public.market_ingestion_runs');
      await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h3_arm()');
    }
  });
});

/* ------------------------------------------------------------------------------------------------ orçamento */
describe('Orçamento da TX3 (D-H3-1): 1 + 3, pausa D4-7 provisória, 57014 não conta, sinal interrompe', () => {
  it('pausa_k = aleatório(0, 250 ms × 2^(k−1)), teto de 2 s', () => {
    expect([1, 2, 3, 4, 5].map((k) => tx3PauseMs(k, () => 0.999999))).toEqual([249, 499, 999, 1999, 1999]);
    expect(tx3PauseMs(3, () => 0)).toBe(0);
    expect(TX3_MAX_EXECUTIONS).toBe(4);
  });

  it('55P03 (run travada por outra sessão) conta: 4 execuções e desiste sem escrever; liberada antes, a seguinte confirma', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h, (await sourceRow()).id);
    const lock = await adminClient('tf_test_lock'); extra.push(lock);
    await lock.query('BEGIN'); await lock.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    expect(await runTx3(h.deps, job, req(run.id), { random: ZERO })).toEqual({ state: 'not_confirmed', executions: 4, detail: 'budget' });
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
    // liberado depois da 1ª execução: a 2ª confirma
    let n = 0;
    const tx3 = runTx3(h.deps, job, req(run.id), { random: () => { if (n++ === 0) void lock.query('ROLLBACK'); return 0.9; } });
    expect(await tx3).toMatchObject({ state: 'confirmed', via: 'committed', executions: 2 });
  });

  it('57014 (statement_timeout no gatilho) não conta: uma execução, não confirmada; pausa interrompida pelo ctx.signal', async () => {
    const h = units(P({ statementTimeoutMs: 600, lockTimeoutMs: 300 }));
    const { job, run } = await jRun(h, (await sourceRow()).id);
    await ctl(run.id, { sleepS: 2 });
    expect(await runTx3(h.deps, job, req(run.id))).toEqual({ state: 'not_confirmed', executions: 1, detail: '57014' });
    await admin.query('DELETE FROM public.tf_test_h3_ctl');
    // 55P03 com o sinal já abortado: não pausa nem repete
    const lock = await adminClient('tf_test_lock'); extra.push(lock);
    await lock.query('BEGIN'); await lock.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    const ac = new AbortController(); ac.abort();
    expect(await runTx3(h.deps, job, req(run.id), { signal: ac.signal, random: ZERO })).toEqual({ state: 'not_confirmed', executions: 1, detail: 'signal' });
    // sinal abortado DURANTE a pausa (≈ 250 ms): a pausa termina na hora, sem nova execução
    const ac2 = new AbortController();
    let paused = 0;
    const p = runTx3(h.deps, job, req(run.id), { signal: ac2.signal, random: () => { paused = Date.now(); setTimeout(() => ac2.abort(), 30); return 0.999; } });
    expect(await p).toEqual({ state: 'not_confirmed', executions: 1, detail: 'signal' });
    expect(Date.now() - paused).toBeLessThan(200);
    await lock.query('ROLLBACK');
    expect(await runRow(run.id)).toMatchObject({ status: 'running' });
  });
});

/* ------------------------------------------------------------------------------------------------ TQ5 / TZ5 */
/** Proxy que derruba a conexão da TX3 (marcada pela instrução (1)) no `COMMIT`: antes de repassá-lo ou depois da resposta. */
async function commitDropProxy(where: 'before' | 'after', o: { blockReread?: boolean } = {}) {
  const st = { marked: new Set<number>(), dropped: false };
  const rules: ProxyRules = {
    onClientMessage: (conn, _m, text) => {
      if (text === TX3_RUN_FENCE_J_SQL && !st.dropped) st.marked.add(conn.id);
      if (o.blockReread && st.dropped && text === TX3_REREAD_SQL) return 'close';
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
  return { proxy, st };
}

describe('TQ5/TZ5 — resultado desconhecido da TX3 e releitura NV9 (só leitura, pela unidade tx3, depois do canal livre)', () => {
  it('conexão derrubada depois do COMMIT → releitura (i): confirmada sem nova execução; nada refeito', async () => {
    const { proxy, st } = await commitDropProxy('after');
    const h = units(P(), proxy);
    const s = await sourceWithListing();
    const l0 = await listings(s.id);
    const { job, run } = await jRun(h, s.id);
    expect(await runTx3(h.deps, job, req(run.id, { complete: true, absences: await absencesOf(s.id, run.started_at) }))).toEqual({ state: 'confirmed', via: 'reread', executions: 1 });
    expect(st.dropped).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', complete: true });
    expect((await listings(s.id))[0].missed_runs).toBe(l0[0].missed_runs + 1);
    expect(h.cap.named('job.tx3_confirmed_by_reread')).toHaveLength(1);
  }, 60_000);

  it('conexão derrubada antes do COMMIT → releitura (ii): running → conta e executa de novo → confirmada pelo COMMIT', async () => {
    const { proxy, st } = await commitDropProxy('before');
    const h = units(P(), proxy);
    const { job, run } = await jRun(h, (await sourceRow()).id);
    expect(await runTx3(h.deps, job, req(run.id), { random: ZERO })).toEqual({ state: 'confirmed', via: 'committed', executions: 2 });
    expect(st.dropped).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded' });
  }, 60_000);

  it('releitura impossível → indeterminate: nada mais é escrito (não presume confirmação nem ausência dela)', async () => {
    const { proxy } = await commitDropProxy('after', { blockReread: true });
    const h = units(P(), proxy);
    const { job, run } = await jRun(h, (await sourceRow()).id);
    expect(await runTx3(h.deps, job, req(run.id))).toMatchObject({ state: 'indeterminate', executions: 1, detail: 'reread_failed' });
    expect(await runRow(run.id)).toMatchObject({ status: 'succeeded' }); // a TX3 tinha confirmado: só o estado persistido sabe
    expect((await admin.query('SELECT status, lease_token FROM jobs WHERE id = $1', [job.jobId])).rows[0]).toEqual({ status: 'running', lease_token: job.token });
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------ porto */
describe('Porto (D-H3-4): estado da TX3, fechamento e nenhuma ingestão nova depois da TX3 confirmada', () => {
  it('confirmada → tx1/tx3 recusadas sem tocar o banco; fechado → recusa imediata; estado gravado antes de devolver', async () => {
    const h = units();
    const src = (await sourceRow()).id;
    const job = await ownedJob();
    const ctl1 = createIngestPort(h.deps, job);
    expect(ctl1.tx3State()).toBe('none');
    const r1 = await ctl1.port.tx1({ sourceId: src, uploadId: null });
    if (r1.kind !== 'created') throw new Error(r1.kind);
    expect(await ctl1.port.tx3(req(r1.run.id))).toEqual({ kind: 'confirmed', via: 'committed' });
    expect(ctl1.tx3State()).toBe('confirmed');
    const obs = installObserver(() => true);
    try {
      await expect(ctl1.port.tx1({ sourceId: src, uploadId: null })).rejects.toEqual(new IngestPortClosedError('tx3_confirmed'));
      await expect(ctl1.port.tx3(req(r1.run.id))).rejects.toBeInstanceOf(IngestPortClosedError);
      const ctl2 = createIngestPort(h.deps, job);
      ctl2.close();
      await expect(ctl2.port.tx0(src)).rejects.toEqual(new IngestPortClosedError('closed'));
      expect(obs.records).toEqual([]);
    } finally { obs.uninstall(); }
    // não confirmada: o handler recebe Tx3NotConfirmedError com o estado
    const ctl3 = createIngestPort(h.deps, { ...job, token: '00000000-0000-0000-0000-000000000001' });
    await expect(ctl3.port.tx3(req(r1.run.id))).rejects.toEqual(new Tx3NotConfirmedError('lost', 'reread'));
    expect(ctl3.tx3State()).toBe('lost');
  });
});

/* ------------------------------------------------------------------------------- SIGTERM (TG6/TZ5, D-H3-4) */
describe('SIGTERM e a TX3 (regras A, B e C da §5.4; SA §9): o ciclo decide pelo estado da TX3, nunca pelo sinal', () => {
  const GRACE = 1500;
  const PS = () => smallParams({ heartbeatSeconds: 1, leaseSeconds: 6, recoveryGraceSeconds: 1, selfFenceSeconds: 5,
    heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 6000 });
  function clientQueryLog() {
    const log: { t: number; text: string }[] = [];
    const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
    const orig = proto.query;
    proto.query = function (this: pg.Client, ...args: unknown[]) {
      const cfg = args[0] as string | { text?: string };
      const app = String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '');
      if (app.startsWith('tfp1:')) log.push({ t: Date.now(), text: typeof cfg === 'string' ? cfg : cfg?.text ?? '' });
      return orig.apply(this, args);
    };
    return { since: (t: number) => log.filter((q) => q.t >= t).map((q) => q.text), uninstall: () => { proto.query = orig; } };
  }
  async function composed(handlers: (t: string) => RuntimeHandler | undefined, rules?: ProxyRules): Promise<Composed> {
    const proxy = rules ? await startPgProxy(testDbTarget(), rules) : undefined;
    const c = composedRuntime({ params: PS(), shutdownGraceMs: GRACE, maintenanceEveryMs: 60_000, handlers, proxy });
    closers.push({ close: async () => { await c.close(); await proxy?.close(); } });
    c.rt.start();
    await expect.poll(() => c.rt.gate.inBootWindow(), { timeout: 15_000, interval: 50 }).toBe(false);
    await expect.poll(async () => { try { await c.rt.sweep.runOnce(); } catch { /* varredura agendada em curso */ } return c.rt.gate.isOpen(); }, { timeout: 10_000, interval: 100 }).toBe(true);
    await expect.poll(() => c.rt.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
    return c;
  }
  const runsOfJob = async (jobId: string) => (await admin.query('SELECT id, status FROM market_ingestion_runs WHERE job_id = $1', [jobId])).rows;

  it('TG6 (não arquivo): SIGTERM depois da TX3 confirmada, handler lança no abort → conclusão; attempts não devolvido; sem liberação; nenhuma run nova; anúncios intactos', async () => {
    const s = await sourceWithListing();
    let afterTx3 = false;
    const h: RuntimeHandler = async (_p, ctx) => {
      await ctx.ingest.tx0(s.id);
      const r1 = await ctx.ingest.tx1({ sourceId: s.id, uploadId: null });
      if (r1.kind !== 'created') throw new Error(r1.kind);
      await ctx.ingest.tx3(req(r1.run.id, { complete: true, absences: { sourceId: s.id, startedAt: r1.run.started_at, threshold: 5 } }));
      afterTx3 = true;
      await new Promise((_r, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('abortado depois da TX3'))));
    };
    const c = await composed((t) => (t === 's02.h3_tg6' ? h : undefined));
    const log = clientQueryLog();
    try {
      const id = await insertJob(admin, { type: 's02.h3_tg6' });
      await expect.poll(() => afterTx3, { timeout: 10_000, interval: 20 }).toBe(true);
      const l1 = await listings(s.id);
      const t0 = Date.now();
      await c.rt.drain();
      expect(await jobRow(admin, id)).toMatchObject({ status: 'succeeded', attempts: 1, lease_token: null });
      expect(log.since(t0).filter((q) => q === REVOKE_COMPLETE_SQL)).toHaveLength(1);
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL || q === REVOKE_FAIL_SQL)).toEqual([]);
      expect(c.cap.named('job.shutdown_released')).toEqual([]);
      expect(c.cap.named('job.tx3_confirmed_completion').map((e) => e.fields.settled)).toEqual(['threw']);
      expect((await runsOfJob(id)).map((r) => r.status)).toEqual(['succeeded']);
      expect(await listings(s.id)).toEqual(l1);
    } finally { log.uninstall(); }
  }, 60_000);

  it('TG6 (feed de arquivo): SIGTERM depois da TX3, handler não retorna em SG → conclusão; upload ingested não reprocessado', async () => {
    if (!adm) { adm = await register('Admin H3'); await makePlatformAdmin(adm.id); }
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [feedRow(uniq('G'))])).uploadId as string;
    let afterTx3 = false;
    const h: RuntimeHandler = async (_p, ctx) => {
      const r1 = await ctx.ingest.tx1({ sourceId: f.id, uploadId: up });
      if (r1.kind !== 'created') throw new Error(r1.kind);
      await ctx.ingest.tx3(req(r1.run.id, { upload: { id: up, ingested: true } }));
      afterTx3 = true;
      await new Promise(() => {}); // ignora o sinal
    };
    const c = await composed((t) => (t === 's02.h3_tg6f' ? h : undefined));
    const log = clientQueryLog();
    try {
      const id = await insertJob(admin, { type: 's02.h3_tg6f' });
      await expect.poll(() => afterTx3, { timeout: 10_000, interval: 20 }).toBe(true);
      const t0 = Date.now();
      await c.rt.drain();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(GRACE - 50);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toEqual([]);
      expect(c.cap.named('job.tx3_confirmed_completion').map((e) => e.fields.settled)).toEqual(['grace_expired']);
      expect(await uploadRow(up)).toMatchObject({ status: 'ingested' });
      expect(await feedRows(up)).toBe(0);
      expect((await runsOfJob(id)).map((r) => r.status)).toEqual(['succeeded']);
    } finally { log.uninstall(); }
  }, 60_000);

  for (const fail of [false, true]) {
    it(`TZ5: TX3 em voo quando SG vence (gatilho de 2,5 s) → o ciclo fecha o porto, espera a unidade e decide pelo resultado: ${fail ? 'ROLLBACK → liberação graceful (regra B)' : 'COMMIT → conclusão (regra A)'}`, async () => {
      const src = (await sourceRow()).id;
      let inTx3 = false;
      const h: RuntimeHandler = async (_p, ctx) => {
        const r1 = await ctx.ingest.tx1({ sourceId: src, uploadId: null });
        if (r1.kind !== 'created') throw new Error(r1.kind);
        await ctl(r1.run.id, { sleepS: 2.5, fail });
        inTx3 = true;
        await ctx.ingest.tx3(req(r1.run.id));
        await new Promise(() => {}); // depois da TX3 o handler não retorna
      };
      const c = await composed((t) => (t === 's02.h3_inflight' ? h : undefined));
      const log = clientQueryLog();
      try {
        const id = await insertJob(admin, { type: 's02.h3_inflight' });
        await expect.poll(() => inTx3, { timeout: 10_000, interval: 20 }).toBe(true);
        await sleep(200); // a TX3 está no UPDATE da run, dentro do gatilho
        const t0 = Date.now();
        await c.rt.drain();
        const took = Date.now() - t0;
        expect(took).toBeGreaterThanOrEqual(2000); // esperou a TX3 além de SG (1,5 s)
        const runs = await runsOfJob(id);
        if (!fail) {
          expect(runs.map((r) => r.status)).toEqual(['succeeded']);
          expect(await jobRow(admin, id)).toMatchObject({ status: 'succeeded', attempts: 1 });
          expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toEqual([]);
          expect(c.cap.named('job.tx3_confirmed_completion').map((e) => e.fields.settled)).toEqual(['grace_expired']);
        } else {
          // H5 (D-H5-1/D-H5-5; SA §9 passo 5): TX3 desfeita no fim de SG → TX-F `shutdown` pelo ciclo, depois da unidade em voo e
          // antes da liberação (antes do H5: `running`, liberada depois pela regra (a))
          expect((await admin.query('SELECT status, error_code FROM market_ingestion_runs WHERE job_id = $1', [id])).rows).toEqual([{ status: 'failed', error_code: 'shutdown' }]);
          expect(c.cap.named('job.txf_by_cycle').map((e) => [e.fields.result, e.fields.rows])).toEqual([['closed', 1]]);
          expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento' });
          expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toHaveLength(1);
          expect(log.since(t0).filter((q) => q === REVOKE_COMPLETE_SQL)).toEqual([]);
        }
      } finally { log.uninstall(); }
    }, 60_000);
  }

  it('TZ5 (regra C): TX3 com COMMIT de resultado desconhecido e releitura impossível → nenhuma escrita final (sem conclusão, falha nem liberação)', async () => {
    const src = (await sourceRow()).id;
    const st = { marked: new Set<number>(), dropped: false };
    const rules: ProxyRules = {
      onClientMessage: (conn, _m, text) => {
        if (text === TX3_RUN_FENCE_J_SQL) st.marked.add(conn.id);
        if (st.dropped && text === TX3_REREAD_SQL) return 'close';
        return 'pass';
      },
      onServerMessage: (conn, m, ctx) => {
        if (ctx.pendingQuery === 'COMMIT' && st.marked.has(conn.id) && !st.dropped) { st.dropped = true; return 'close'; }
        return [m.bytes];
      },
    };
    let threw: unknown;
    const h: RuntimeHandler = async (_p, ctx) => {
      const r1 = await ctx.ingest.tx1({ sourceId: src, uploadId: null });
      if (r1.kind !== 'created') throw new Error(r1.kind);
      try { await ctx.ingest.tx3(req(r1.run.id)); } catch (e) { threw = e; throw e; }
    };
    const c = await composed((t) => (t === 's02.h3_indet' ? h : undefined), rules);
    const log = clientQueryLog();
    try {
      const t0 = Date.now();
      const id = await insertJob(admin, { type: 's02.h3_indet' });
      await expect.poll(() => c.cap.named('job.tx3_indeterminate').length, { timeout: 30_000, interval: 50 }).toBe(1);
      expect(threw).toEqual(new Tx3NotConfirmedError('indeterminate', 'reread_failed'));
      const j = await jobRow(admin, id);
      expect(j).toMatchObject({ status: 'running', attempts: 1 });
      expect(j.lease_token).not.toBeNull();
      expect(log.since(t0).filter((q) => q === REVOKE_COMPLETE_SQL || q === REVOKE_FAIL_SQL || q === REVOKE_GRACEFUL_SQL)).toEqual([]);
      expect((await runsOfJob(id)).map((r) => r.status)).toEqual(['succeeded']); // confirmou; só o estado persistido decide depois
    } finally { log.uninstall(); }
  }, 60_000);
});
