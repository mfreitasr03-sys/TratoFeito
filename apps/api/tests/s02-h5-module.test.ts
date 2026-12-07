/**
 * S0.2 PR 4, H5.3 — TX-F no módulo de ingestão (SYSTEM_ARCHITECTURE §3.4 e §3.5; TS TO7, TO9, TO10; decisões D-H5-1 a
 * D-H5-6 e D-H5-8): o `fail()` legado sem fence não existe mais; toda exceção depois da TX1 (inclusive fora do laço de páginas,
 * AF16) termina na TX-F pelo porto, com o código da matriz da SA. Estado persistido conferido (run, upload, linhas brutas,
 * anúncios, métricas, fila).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { runSourceForJob, txfCodeFor } from '../src/modules/market-radar/ingestion.service.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import { RateLimitedError, SourceUnavailableError, type CandidateListing, type MarketSourceAdapter, type Page } from '../src/modules/market-radar/sources/types.js';
import {
  IngestAbortedError, IngestPortClosedError, IngestUnitError, JobAbortReason, LeaseLostError, Tx3NotConfirmedError, TxDeadlineExceededError,
  type JobIngestPort, type RunCounters,
} from '../src/shared/ingest-port.js';
import { TXF_CODES } from '../src/worker/bodies/run-close.js';
import { createIngestPort } from '../src/worker/protocol/units/ingest.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, type Session } from './helpers.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { unitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
const units = (params = P()) => { const h = unitsHarness({ role: 'app', params }); closers.push(h); return h; };
const ZERO = () => 0;

beforeAll(async () => {
  admin = await adminClient();
  // gatilho de teste: falha (P0001) no INSERT do anúncio da fonte marcada; atraso no UPDATE da run só para os estados da TX3
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h5m_ctl (source_id uuid PRIMARY KEY, fail_listing boolean NOT NULL DEFAULT false, tx3_sleep_s float8 NOT NULL DEFAULT 0)');
  await admin.query('GRANT SELECT ON public.tf_test_h5m_ctl TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h5m_listing() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.tf_test_h5m_ctl WHERE source_id = NEW.source_id AND fail_listing) THEN RAISE EXCEPTION 'falha injetada no lote (H5)'; END IF;
      RETURN NEW;
    END $$`);
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h5m_run() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h5m_ctl WHERE source_id = NEW.source_id;
      IF FOUND AND c.tx3_sleep_s > 0 AND NEW.status IN ('succeeded','partial') THEN PERFORM pg_sleep(c.tx3_sleep_s); END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5m_listing ON public.market_listings');
  await admin.query('CREATE TRIGGER tf_test_h5m_listing BEFORE INSERT ON public.market_listings FOR EACH ROW EXECUTE FUNCTION public.tf_test_h5m_listing()');
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5m_run ON public.market_ingestion_runs');
  await admin.query('CREATE TRIGGER tf_test_h5m_run BEFORE UPDATE ON public.market_ingestion_runs FOR EACH ROW EXECUTE FUNCTION public.tf_test_h5m_run()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5m_listing ON public.market_listings');
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h5m_run ON public.market_ingestion_runs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h5m_listing()');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h5m_run()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h5m_ctl');
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h5m_ctl'); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of closers.splice(0).reverse()) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

let seq = 0;
async function sourceRow(): Promise<{ id: string; code: string }> {
  const code = `s02h5m-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H5m', 'api_provider', 'approved', 'contrato sintético de teste', '{"store":true,"display":true,"aggregate":true,"redistribute":false}', true) RETURNING id`, [code])).rows[0].id;
  touched.push(id);
  return { id, code };
}
async function ownedJob(): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h5m')
     RETURNING id, lease_token`)).rows[0];
  return { jobId: r.id, token: r.lease_token };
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
const adapterFor = (code: string, a: MarketSourceAdapter) => { registerAdapter(code, () => a); adapters.push(code); };
const jobRuns = async (jobId: string) => (await admin.query(`SELECT id, status, error_code, error_message, seen_count, created_count, rejected_count
  FROM market_ingestion_runs WHERE job_id = $1 ORDER BY started_at`, [jobId])).rows;
const metrics = async (runId: string) => (await admin.query('SELECT coverage, created FROM market_run_metrics WHERE run_id = $1', [runId])).rows;
const listings = async (src: string) => (await admin.query('SELECT external_id FROM market_listings WHERE source_id = $1 ORDER BY external_id', [src])).rows.map((r) => r.external_id);

describe('Classificação (SA §3.4/§3.5; D-H5-3, D-H5-4, D-H5-8)', () => {
  it('matriz: códigos só do conjunto da TX-F; TX3 lost/indeterminate e porto fechado sem TX-F', () => {
    const sh = new AbortController(); sh.abort(new JobAbortReason('shutdown'));
    const ll = new AbortController(); ll.abort(new JobAbortReason('lease_lost'));
    const cases: [unknown, AbortSignal | undefined, string | null][] = [
      [new Error('x'), undefined, 'error'],
      [new IngestUnitError('tx2', 'unknown', 'body_unknown'), undefined, 'error'],
      [new IngestUnitError('tx2', 'budget', '55P03'), undefined, 'error'],
      [new SourceUnavailableError('fora do ar'), undefined, 'unavailable'],
      [Object.assign(new Error('banco'), { code: '57P01' }), undefined, 'error'],
      [Object.assign(new Error('st'), { code: '57014' }), undefined, 'timeout'],
      [new TxDeadlineExceededError('tx2', 1), undefined, 'timeout'],
      [new Tx3NotConfirmedError('not_confirmed', '57014'), undefined, 'timeout'],
      [new Tx3NotConfirmedError('not_confirmed', 'deadline'), undefined, 'timeout'],
      [new Tx3NotConfirmedError('not_confirmed', 'budget'), undefined, 'error'],
      [new Tx3NotConfirmedError('not_confirmed', 'signal'), sh.signal, 'shutdown'],
      [new Tx3NotConfirmedError('not_confirmed', 'signal'), ll.signal, 'lease_lost'],
      [new Tx3NotConfirmedError('lost', 'job_fence'), undefined, null],
      [new Tx3NotConfirmedError('indeterminate', 'reread_failed'), undefined, null],
      [new LeaseLostError('token'), undefined, 'lease_lost'],
      [new IngestAbortedError('page'), sh.signal, 'shutdown'],
      [new IngestAbortedError('batch'), ll.signal, 'lease_lost'],
      [new IngestAbortedError('batch'), undefined, 'lease_lost'],
      [new IngestPortClosedError('closed'), undefined, null],
    ];
    for (const [e, sig, code] of cases) {
      expect(txfCodeFor(e, sig), String((e as Error).name)).toBe(code);
      if (code !== null) expect(TXF_CODES).toContain(code);
    }
  });
});

describe('TO7/TO9/TO10 — exceção depois da TX1 → TX-F pelo porto (caminho J); upload e linhas brutas preservados', () => {
  it('erro comum no lote → failed/error com os contadores; métricas (TX-F com 1 linha); contadores publicados no porto', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new Pages(s.code, [['E1', 'E2'], ['E3']]));
    await admin.query('INSERT INTO public.tf_test_h5m_ctl (source_id) VALUES ($1)', [s.id]);
    const job = await ownedJob();
    const base = createIngestPort(h.deps, job).port;
    const reports: RunCounters[] = [];
    let n = 0;
    const port: JobIngestPort = { ...base, report: (c) => { reports.push(c); base.report(c); }, tx2: async (r) => { if (n++ === 1) await admin.query('UPDATE public.tf_test_h5m_ctl SET fail_listing = true WHERE source_id = $1', [s.id]); return base.tx2(r); } };
    await expect(runSourceForJob(s.code, port)).rejects.toThrow(/falha injetada no lote/);
    expect(reports).toEqual([{ seen: 2, created: 2, updated: 0, priceChanges: 0, rejected: 0 }]); // só o lote confirmado
    const [run] = await jobRuns(job.jobId);
    // D-E3: só o lote confirmado (E1, E2); o E3 do lote desfeito não entra em seen
    expect(run).toMatchObject({ status: 'failed', error_code: 'error', error_message: expect.stringMatching(/^tx2: falha injetada no lote/), seen_count: 2, created_count: 2, rejected_count: 0 });
    expect(await metrics(run.id)).toEqual([{ coverage: 'incomplete', created: 2 }]);
    expect(await listings(s.id)).toEqual(['E1', 'E2']);
  });

  it('SourceUnavailableError → unavailable (D-H5-8); upload ready e linhas preservadas no feed de arquivo', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new Pages(s.code, [['U1']], () => { throw new SourceUnavailableError('fonte fora do ar'); }));
    const job = await ownedJob();
    await expect(runSourceForJob(s.code, createIngestPort(h.deps, job).port)).rejects.toThrow(/fonte fora do ar/);
    expect((await jobRuns(job.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'unavailable', error_message: 'fetch: fonte fora do ar' });
    // feed de arquivo (caminho D, mesmo núcleo): exceção no lote → TX-F; upload ready, linhas preservadas (TO7)
    const adm: Session = await register('Admin H5m');
    await makePlatformAdmin(adm.id);
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [['F1', 'car', 'Marca', 'Modelo F1', '2021', '2022', '45000', '8990050', 'sim'].join(',')])).uploadId as string;
    await admin.query('INSERT INTO public.tf_test_h5m_ctl (source_id, fail_listing) VALUES ($1, true)', [f.id]);
    const rows0 = (await admin.query('SELECT count(*)::int AS n FROM market_feed_rows WHERE upload_id = $1', [up])).rows[0].n;
    const { ingestPartnerFeed } = await import('../src/modules/market-radar/ingestion.direct.js');
    await expect(ingestPartnerFeed(f.code)).rejects.toThrow(/falha injetada/);
    expect((await admin.query('SELECT status FROM market_feed_uploads WHERE id = $1', [up])).rows[0].status).toBe('ready');
    expect((await admin.query('SELECT count(*)::int AS n FROM market_feed_rows WHERE upload_id = $1', [up])).rows[0].n).toBe(rows0);
    expect((await admin.query('SELECT status, error_code FROM market_ingestion_runs WHERE feed_upload_id = $1', [up])).rows).toEqual([{ status: 'failed', error_code: 'error' }]);
  });

  it('TO10: TX3 com BT esgotado (rate_limited) → TX-F timeout; nenhum retry enfileirado; TX3 com 57014 → timeout', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new Pages(s.code, [['R1']], () => { throw new RateLimitedError(60, 'limite'); }));
    await admin.query('INSERT INTO public.tf_test_h5m_ctl (source_id, tx3_sleep_s) VALUES ($1, 0.6)', [s.id]);
    const job = await ownedJob();
    await expect(runSourceForJob(s.code, createIngestPort(h.deps, job, { batchTxMaxMs: 300, random: ZERO }).port)).rejects.toMatchObject({ name: 'Tx3NotConfirmedError', detail: 'deadline' });
    expect((await jobRuns(job.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'timeout', error_message: expect.stringMatching(/^tx3: TX3 não confirmada \(not_confirmed: deadline\)/) });
    expect((await admin.query('SELECT count(*)::int AS n FROM jobs WHERE dedup_key = $1', [`market.ingest:${s.code}:retry`])).rows[0].n).toBe(0);
    // 57014 na TX3 (ST curto): timeout
    const h2 = units(P({ statementTimeoutMs: 400, lockTimeoutMs: 200, idleInTxTimeoutMs: 5000 }));
    const s2 = await sourceRow();
    adapterFor(s2.code, new Pages(s2.code, [['T1']]));
    await admin.query('INSERT INTO public.tf_test_h5m_ctl (source_id, tx3_sleep_s) VALUES ($1, 1)', [s2.id]);
    const job2 = await ownedJob();
    await expect(runSourceForJob(s2.code, createIngestPort(h2.deps, job2, { random: ZERO }).port)).rejects.toMatchObject({ name: 'Tx3NotConfirmedError', detail: '57014' });
    expect((await jobRuns(job2.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'timeout', created_count: 1 });
    expect(await listings(s2.id)).toEqual(['T1']); // o lote confirmado continua; a TX3 desfeita não deixou nada
  });

  it('TX3 perdida (token trocado antes da finalização) → nenhuma TX-F: run running para a regra (a), sem métricas (D-H5-4)', async () => {
    const h = units();
    const s = await sourceRow();
    const job = await ownedJob();
    adapterFor(s.code, new Pages(s.code, [['L1']]));
    const base = createIngestPort(h.deps, job).port;
    const port: JobIngestPort = { ...base, tx3: async (r) => { await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]); return base.tx3(r); } };
    await expect(runSourceForJob(s.code, port)).rejects.toMatchObject({ name: 'Tx3NotConfirmedError', state: 'lost' });
    const [run] = await jobRuns(job.jobId);
    expect(run).toMatchObject({ status: 'running', error_code: null });
    expect(await metrics(run.id)).toEqual([]);
  });

  it('TX-F sem posse (fence do job) ou bloqueada → nada escrito e sem métricas; exceção original preservada', async () => {
    const h = units(P({ lockTimeoutMs: 200 }));
    const s = await sourceRow();
    const job = await ownedJob();
    adapterFor(s.code, new Pages(s.code, [['B1'], ['B2']], async (i) => { if (i === 1) throw new Error('falha depois do 1º lote'); }));
    const lk = await adminClient('tf_test_h5m_lock'); extra.push(lk);
    const base = createIngestPort(h.deps, job, { random: ZERO }).port;
    const port: JobIngestPort = { ...base, txf: async (r) => {
      await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [r.runId]);
      try { return await base.txf(r); } finally { await lk.query('ROLLBACK'); }
    } };
    await expect(runSourceForJob(s.code, port)).rejects.toThrow('falha depois do 1º lote');
    const [run] = await jobRuns(job.jobId);
    expect(run).toMatchObject({ status: 'running' }); // TX-F desistiu (4 × 55P03): a run fica para a regra (a)
    expect(await metrics(run.id)).toEqual([]);
  });

  it('AF16: exceção fora do laço — loadAliases e a contagem observedBefore depois do laço → TX-F (error), com a etapa na mensagem', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new Pages(s.code, [['A1']]));
    const ddl = await adminClient('tf_test_h5m_ddl'); extra.push(ddl);
    const job = await ownedJob();
    const base = createIngestPort(h.deps, job).port;
    // loadAliases: a tabela de aliases some depois da TX1 (DDL de teste, desfeito logo depois)
    const p1: JobIngestPort = { ...base, tx1: async (r) => { const x = await base.tx1(r); await ddl.query('ALTER TABLE catalog_aliases RENAME TO tf_h5m_aliases'); return x; } };
    try {
      await expect(runSourceForJob(s.code, p1)).rejects.toMatchObject({ code: '42P01' });
    } finally { await ddl.query('ALTER TABLE IF EXISTS tf_h5m_aliases RENAME TO catalog_aliases'); }
    expect((await jobRuns(job.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'error', error_message: expect.stringMatching(/^aliases: /) });
    // observedBefore depois do laço: market_listings indisponível depois do último lote confirmado
    const job2 = await ownedJob();
    const base2 = createIngestPort(h.deps, job2).port;
    const p2: JobIngestPort = { ...base2, tx2: async (r) => { const x = await base2.tx2(r); await ddl.query('ALTER TABLE market_listings RENAME TO tf_h5m_listings'); return x; } };
    try {
      await expect(runSourceForJob(s.code, p2)).rejects.toMatchObject({ code: '42P01' });
    } finally { await ddl.query('ALTER TABLE IF EXISTS tf_h5m_listings RENAME TO market_listings'); }
    expect((await jobRuns(job2.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'error', error_message: expect.stringMatching(/^observed_after: /), created_count: 1 });
  });

  it('porto fechado pelo ciclo → o módulo não fecha a run (a decisão é do ciclo); caminho D: TX-F D', async () => {
    const h = units();
    const s = await sourceRow();
    const job = await ownedJob();
    const ctl = createIngestPort(h.deps, job);
    adapterFor(s.code, new Pages(s.code, [['C1'], ['C2']], (i) => { if (i === 1) ctl.close(); }));
    await expect(runSourceForJob(s.code, ctl.port)).rejects.toBeInstanceOf(IngestPortClosedError);
    expect((await jobRuns(job.jobId))[0]).toMatchObject({ status: 'running' });
    expect(ctl.txfState()).toBe('none');
    // caminho D: erro comum → TX-F D (job_id nulo)
    const d = await sourceRow();
    adapterFor(d.code, new Pages(d.code, [['D1']], () => { throw new Error('falha D'); }));
    await expect(runSource(d.code)).rejects.toThrow('falha D');
    expect((await admin.query('SELECT status, error_code, job_id FROM market_ingestion_runs WHERE source_id = $1', [d.id])).rows).toEqual([{ status: 'failed', error_code: 'error', job_id: null }]);
  });
});

/* ----------------------------------------------------------------------------------------------- D-E3 (contadores) */
/** Itens com prefixo `X` são rejeitados na normalização (somam `rejected` antes da TX2). */
class RejectingPages extends Pages {
  override normalize(raw: unknown): CandidateListing {
    if ((raw as string).startsWith('X')) throw new Error(`item inválido ${raw as string}`);
    return super.normalize(raw);
  }
}
const failFrom = (sourceId: string) => admin.query('INSERT INTO public.tf_test_h5m_ctl (source_id, fail_listing) VALUES ($1, true) ON CONFLICT (source_id) DO UPDATE SET fail_listing = true', [sourceId]);
const counts = async (jobId: string) => (await admin.query(
  'SELECT seen_count AS seen, created_count AS created, updated_count AS updated, price_changes AS "priceChanges", rejected_count AS rejected FROM market_ingestion_runs WHERE job_id = $1', [jobId])).rows[0];

describe('D-E3 — a TX-F do módulo grava só os contadores do último lote confirmado (como a do ciclo)', () => {
  it('lote desfeito não entra em seen nem rejected; o lote anterior confirmado continua contado (inclusive seus rejeitados)', async () => {
    const h = units();
    const s = await sourceRow();
    // página 1: E1 válido + XR1 rejeitado (confirmada); página 2: E2 válido + XR2, XR3 rejeitados (lote desfeito)
    adapterFor(s.code, new RejectingPages(s.code, [['E1', 'XR1'], ['E2', 'XR2', 'XR3']], async (i) => { if (i === 1) await failFrom(s.id); }));
    const job = await ownedJob();
    await expect(runSourceForJob(s.code, createIngestPort(h.deps, job).port)).rejects.toThrow(/falha injetada no lote/);
    // em memória o laço chegou a seen 5 / rejected 3; persistido: só a página 1
    expect(await counts(job.jobId)).toEqual({ seen: 2, created: 1, updated: 0, priceChanges: 0, rejected: 1 });
    expect((await jobRuns(job.jobId))[0]).toMatchObject({ status: 'failed', error_code: 'error' });
    expect(await listings(s.id)).toEqual(['E1']);
  });

  it('nenhum lote confirmado → contadores zerados (o primeiro lote é desfeito; seus vistos e rejeitados não entram)', async () => {
    const h = units();
    const s = await sourceRow();
    await failFrom(s.id);
    adapterFor(s.code, new RejectingPages(s.code, [['E1', 'E2', 'XR1']]));
    const job = await ownedJob();
    await expect(runSourceForJob(s.code, createIngestPort(h.deps, job).port)).rejects.toThrow(/falha injetada no lote/);
    expect(await counts(job.jobId)).toEqual({ seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 });
    expect(await listings(s.id)).toEqual([]);
  });

  it('exceção fora do lote depois de lotes confirmados (fetch da página 3) → os contadores confirmados, idênticos à última publicação', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new RejectingPages(s.code, [['E1', 'XR1'], ['E2'], ['E3']], (i) => { if (i === 2) throw new Error('fetch falhou'); }));
    const job = await ownedJob();
    const base = createIngestPort(h.deps, job).port;
    const reports: RunCounters[] = [];
    await expect(runSourceForJob(s.code, { ...base, report: (c) => { reports.push(c); base.report(c); } })).rejects.toThrow('fetch falhou');
    expect(reports).toHaveLength(2);
    expect(await counts(job.jobId)).toEqual(reports[1]);
    expect(reports[1]).toEqual({ seen: 3, created: 2, updated: 0, priceChanges: 0, rejected: 1 });
  });

  it('consistência: a mesma falha fechada pelo módulo e pelo ciclo (closeRun) grava os mesmos contadores', async () => {
    const h = units();
    const scenario = async (closeBy: 'module' | 'cycle') => {
      const s = await sourceRow();
      const job = await ownedJob();
      const ctl = createIngestPort(h.deps, job);
      adapterFor(s.code, new RejectingPages(s.code, [['E1', 'XR1'], ['E2', 'XR2']], async (i) => { if (i === 1) await failFrom(s.id); }));
      // ciclo: o porto é fechado logo depois do lote desfeito, antes de o módulo tentar a TX-F (que é então recusada)
      const port: JobIngestPort = closeBy === 'module' ? ctl.port
        : { ...ctl.port, tx2: async (r) => { try { return await ctl.port.tx2(r); } catch (e) { ctl.close(); throw e; } } };
      await expect(runSourceForJob(s.code, port)).rejects.toThrow(/falha injetada no lote/);
      if (closeBy === 'cycle') {
        expect(ctl.txfState()).toBe('none'); // o módulo não fechou
        expect(await ctl.closeRun('shutdown', 'ciclo')).toEqual({ kind: 'closed', rows: 1 });
      }
      return counts(job.jobId);
    };
    const byModule = await scenario('module');
    const byCycle = await scenario('cycle');
    expect(byModule).toEqual({ seen: 2, created: 1, updated: 0, priceChanges: 0, rejected: 1 });
    expect(byCycle).toEqual(byModule);
  });

  it('caminho D inalterado (sem ciclo nem publicação): a TX-F D continua com os contadores em memória do laço', async () => {
    const s = await sourceRow();
    adapterFor(s.code, new RejectingPages(s.code, [['E1'], ['E2', 'XR2']], async (i) => { if (i === 1) await failFrom(s.id); }));
    await expect(runSource(s.code)).rejects.toThrow(/falha injetada no lote/);
    expect((await admin.query('SELECT status, error_code, seen_count AS seen, created_count AS created, rejected_count AS rejected FROM market_ingestion_runs WHERE source_id = $1', [s.id])).rows)
      .toEqual([{ status: 'failed', error_code: 'error', seen: 3, created: 1, rejected: 1 }]);
  });
});
