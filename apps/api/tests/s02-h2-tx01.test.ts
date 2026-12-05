/**
 * S0.2 PR 4, H2 — unidades TX0 e TX1 (SYSTEM_ARCHITECTURE §1, §3.1, §3.4, §5.4 e §8), com os corpos no módulo de corpos
 * e o porto do `ctx` (D4-8). Estado persistido conferido em todos os casos (runs, jobs, tokens, uploads, anúncios).
 *
 * - TY5 (TX0, TX1): abertura A, `SET LOCAL` LT, ST, IT e CC (D4-6) na instrução observada (TX0: o `SELECT … FOR UPDATE`
 *   das runs da fonte; TX1: o `SELECT … FOR NO KEY UPDATE` da fonte), `tfp1:`; regra do canal.
 * - TX0: regras (a) e (b) restritas à fonte (TO1, TO4); mesmo resultado nos caminhos J e D (TO2); `55P03` → ROLLBACK só da
 *   limpeza e a coleta segue; TO8 (limpeza confirmada mesmo com a TX1 falhando).
 * - TX1: S → 409 → fence do token → prazo do lease (ordem conferida pelo erro que vence); `55P03` na fonte; vínculo
 *   run → job (TO6: J com os dois não nulos, D com os dois nulos); TO5 (upload não elegível: nenhuma run, limpeza
 *   confirmada); feed de arquivo com o corpo da §8 dentro da TX1.
 * - Guarda F-03 (§5.4): TZ1 (cada estado do conjunto fechado; também pelo handler: job `succeeded`, sem ausência, evento
 *   `market.ingest_already_confirmed`), TZ2 (estados excluídos), TZ4 (runs sem `job_id`, de outro job, históricas), parte
 *   da TX1 do TZ3 (feed de arquivo: a guarda não se aplica) e a asserção TZ6 (no máximo uma run confirmada por job).
 * - Porto do `ctx`: o handler `market.ingest` usa o caminho J (run com o `job_id` e o token da posse) em fonte não arquivo
 *   e em feed de arquivo; o caminho D nunca é usado pelo handler (estado persistido).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pool, withTransaction } from '../src/db/pool.js';
import { runSourceForJob } from '../src/modules/market-radar/ingestion.service.js';
import { DIRECT_PATH_ORPHAN_GRACE_SECONDS, runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { registerMarketHandlers } from '../src/modules/market-radar/jobs.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import { IngestUnitError, LeaseLostError, RunConflictError } from '../src/shared/ingest-port.js';
import { clearHandlers, handlerFor } from '../src/shared/jobs.js';
import { logger } from '../src/shared/logger.js';
import { LOCK_SOURCE_SQL, RUNNING_RUN_SQL } from '../src/worker/bodies/run-claim.js';
import { ORPHAN_RUNS_RULE_A_SQL, ORPHAN_RUNS_SELECT_SOURCE_SQL, releaseOrphanRunsForSource } from '../src/worker/bodies/run-orphans.js';
import { DEFAULT_PROTOCOL_PARAMS } from '../src/worker/protocol/params.js';
import { createIngestPort, runTx0, runTx1 } from '../src/worker/protocol/units/ingest.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, uniq, type Session } from './helpers.js';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { runtimeHarness, type RuntimeHarness } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { installObserver, serverDefaults, unitsHarness, type UnitsHarness } from './support/units-harness.js';

let admin: pg.Client;
const harnesses: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const adapters: string[] = [];
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
const units = (params = P(), proxy?: PgProxy) => { const h = unitsHarness({ params, proxy }); harnesses.push(h); return h; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Proxy que pausa uma vez, antes de repassar a instrução `text` (ociosidade na transação além de IT). */
async function pausingProxy(text: string, ms: number): Promise<PgProxy> {
  let hold = true;
  const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, t) => { if (t === text && hold) { hold = false; await sleep(ms); } return 'pass' as const; } });
  harnesses.push({ close: () => proxy.close() });
  return proxy;
}
const runtime = (params = P()) => {
  const r = runtimeHarness({ params, handlers: handlerFor });
  harnesses.push(r);
  return r;
};

beforeAll(async () => {
  admin = await adminClient();
  clearHandlers();
  registerMarketHandlers();
});
const touched: string[] = [];
afterAll(async () => {
  clearHandlers();
  // nenhuma run running fica para as suítes seguintes (a manutenção conta as órfãs de todas as fontes); fontes sem anúncios
  // são apagadas (market_listing_changes é append-only: fonte com anúncio fica, como nas suítes market-*)
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  // runs do caminho J que ficam (fontes com anúncio: as mudanças de anúncio apontam para elas e são append-only) saem do
  // conjunto "job_id IS NOT NULL" que as suítes seguintes (TJ) apagam; os dois campos juntos, sem combinação inconsistente
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => {
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of harnesses.splice(0)) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

/* ------------------------------------------------------------------------------------------------ fixtures */
let seq = 0;
async function sourceRow(runnable = false): Promise<{ id: string; code: string }> {
  const code = `s02h2-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H2', 'partner_feed', $2, 'contrato sintético de teste', $3, $4) RETURNING id`,
    [code, runnable ? 'approved' : 'unverified', JSON.stringify({ store: runnable, display: true, aggregate: true, redistribute: false }), runnable])).rows[0].id;
  touched.push(id);
  return { id, code };
}
/** Job com posse válida (running, token, lease no futuro) ou alterado conforme `o`. */
async function ownedJob(o: { status?: string; leaseOffsetS?: number } = {}): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', $1, 1, gen_random_uuid(), clock_timestamp() + make_interval(secs => $2), clock_timestamp(), clock_timestamp(), 'h2')
     RETURNING id, lease_token`, [o.status ?? 'running', o.leaseOffsetS ?? 60])).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
async function runRow(src: string, o: { status?: string; errorCode?: string | null; ageMin?: number; jobId?: string | null; token?: string | null } = {}) {
  return (await admin.query(
    `INSERT INTO market_ingestion_runs (source_id, status, error_code, started_at, finished_at, job_id, job_lease_token)
     VALUES ($1, $2, $3, clock_timestamp() - make_interval(mins => $4), CASE WHEN $2 = 'running' THEN NULL ELSE clock_timestamp() END, $5, $6) RETURNING id`,
    [src, o.status ?? 'running', o.errorCode ?? null, o.ageMin ?? 1, o.jobId ?? null, o.token ?? null])).rows[0].id as string;
}
const feedSource = async (adm: Session) => { const f = await makeFeedSource(adm); touched.push(f.id); return f; };
const run = async (id: string) => (await admin.query('SELECT status, error_code, error_message, job_id, job_lease_token FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];
const runsOf = async (src: string) =>
  (await admin.query('SELECT id, status, error_code, job_id, job_lease_token, feed_upload_id, started_at FROM market_ingestion_runs WHERE source_id = $1 ORDER BY started_at, id', [src])).rows;
/** TZ6: no máximo uma run confirmada por job (conjunto fechado da §5.3), em todas as fontes. */
async function maxConfirmedPerJob(): Promise<number> {
  return (await admin.query(`SELECT coalesce(max(n), 0)::int AS m FROM (SELECT count(*) AS n FROM market_ingestion_runs WHERE job_id IS NOT NULL AND (status = 'succeeded'
    OR (status = 'partial' AND error_code IN ('page_limit','rate_limited')) OR (status = 'failed' AND error_code IN ('all_rejected','empty_response'))) GROUP BY job_id) x`)).rows[0].m;
}
/** Sessão de teste que segura um lock (55P03 na unidade). */
async function holdLock(sql: string, params: unknown[]): Promise<pg.Client> {
  const c = await adminClient('tf_test_lock'); extra.push(c);
  await c.query('BEGIN'); await c.query(sql, params);
  return c;
}

const CONFIRMED: [string, string | null][] = [['succeeded', null], ['partial', 'page_limit'], ['partial', 'rate_limited'], ['failed', 'all_rejected'], ['failed', 'empty_response']];
const EXCLUDED: [string, string][] = [['failed', 'error'], ['failed', 'unavailable'], ['failed', 'timeout'], ['failed', 'lease_lost'], ['failed', 'shutdown'], ['failed', 'stale']];

/** Adaptador sintético de fonte não arquivo (registrado por código: não é feed de arquivo). */
class Fake implements MarketSourceAdapter {
  items: Partial<CandidateListing>[] = [];
  constructor(public code: string) {}
  async fetchPage(): Promise<Page> { return { items: this.items, nextCursor: null }; }
  normalize(raw: unknown): CandidateListing {
    return { category: 'car', brand: 'Marca H2', model: 'Modelo H2', version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000,
      fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...(raw as Partial<CandidateListing>) } as CandidateListing;
  }
}
async function collectingSource() {
  const s = await sourceRow(true);
  const a = new Fake(s.code);
  registerAdapter(s.code, () => a); adapters.push(s.code);
  return { ...s, adapter: a };
}

/* ------------------------------------------------------------------------------------------------ TY5 */
describe('TY5 — TX0 e TX1: abertura, SET LOCAL LT, ST, IT e CC da tabela da §3.4, canal job_unit', () => {
  const params = P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 });
  const cases = [
    { kind: 'tx0', text: ORPHAN_RUNS_SELECT_SOURCE_SQL, go: (h: UnitsHarness, t: { jobId: string; token: string }, src: string) => runTx0(h.deps, t, src) },
    { kind: 'tx1', text: LOCK_SOURCE_SQL, go: (h: UnitsHarness, t: { jobId: string; token: string }, src: string) => runTx1(h.deps, t, { sourceId: src, uploadId: null }) },
  ];
  for (const c of cases) {
    it(`${c.kind}: tfp1:, read committed, warning, LT/ST/IT/CC da unidade (≠ servidor); canal job_unit bloqueado → nenhum BEGIN`, async () => {
      const h = units(params);
      const sd = await serverDefaults(admin);
      const src = (await sourceRow()).id;
      const t = await ownedJob();
      const obs = installObserver((x) => x === c.text);
      try {
        expect(await c.go(h, t, src)).toMatchObject({ kind: c.kind === 'tx0' ? 'committed' : 'created' });
        expect(obs.records).toHaveLength(1);
        expect(obs.records[0]).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', lt: '600ms', st: '7s', it: '6s', cc: '2s' });
        for (const k of ['lt', 'st', 'it', 'cc'] as const) expect(obs.records[0][k], k).not.toBe(sd[k]);
        // regra do canal: órfão no canal da unidade do job → nenhuma abertura
        h.orphans.add('job_unit', { processID: 1, secretKey: 2, pid: 3, bs: 'x' });
        const before = obs.records.length;
        if (c.kind === 'tx0') expect(await c.go(h, t, src)).toEqual({ kind: 'not_committed', outcome: 'unknown' });
        else await expect(c.go(h, t, src)).rejects.toBeInstanceOf(IngestUnitError);
        expect(obs.records.length).toBe(before);
      } finally { obs.uninstall(); }
    });
  }
});

describe('TY5 — ociosidade além de IT na TX0 e na TX1: 25P03 pelo listener da unidade, processo vivo, nada escrito, locks liberados', () => {
  const params = P({ idleInTxTimeoutMs: 3000, statementTimeoutMs: 10_000 }); // QT = ST + LT > IT: quem encerra é o servidor, por IT

  it('tx0: pausa entre o SELECT das runs e a regra (a) → desfecho não confirmado (a coleta seguiria para a TX1); a seguinte libera', async () => {
    const src = (await sourceRow()).id;
    const legacy = await runRow(src, { ageMin: 61 });
    const h = units(params, await pausingProxy(ORPHAN_RUNS_RULE_A_SQL, 4500));
    const t = await ownedJob();
    const t0 = Date.now();
    const r1 = await runTx0(h.deps, t, src);
    expect(r1.kind).toBe('not_committed');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3000 - 100);
    expect(await run(legacy)).toMatchObject({ status: 'running' });
    await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true);
    expect(await runTx0(h.deps, t, src)).toMatchObject({ kind: 'committed', stale: 1 });
  }, 30_000);

  it('tx1: pausa depois do lock da fonte → erro (sem run), lock de S liberado; a execução seguinte cria a run', async () => {
    const src = (await sourceRow()).id;
    const h = units(params, await pausingProxy(RUNNING_RUN_SQL, 4500));
    const t = await ownedJob();
    const t0 = Date.now();
    await expect(runTx1(h.deps, t, { sourceId: src, uploadId: null })).rejects.toBeTruthy();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3000 - 100); // não foi erro antes de IT
    expect(Date.now() - t0).toBeLessThan(h.params.queryTimeoutMs);
    expect(await runsOf(src)).toEqual([]);
    const probe = await adminClient('tf_test_lock'); extra.push(probe);
    await probe.query('BEGIN');
    expect((await probe.query('SELECT 1 FROM market_sources WHERE id = $1 FOR UPDATE NOWAIT', [src])).rowCount).toBe(1);
    await probe.query('ROLLBACK');
    await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true);
    expect((await runTx1(h.deps, t, { sourceId: src, uploadId: null })).kind).toBe('created');
  }, 30_000);
});

/* ------------------------------------------------------------------------------------------------ TX0 */
describe('TX0 — corpo da §8 restrito à fonte, transação própria, uma execução', () => {
  it('TO1/TO4: (a) órfã do caminho J liberada sem esperar 60 min; J viva com mais de 60 min nunca stale; outra fonte intocada', async () => {
    const h = units();
    const t = await ownedJob();
    const a = (await sourceRow()).id; const b = (await sourceRow()).id; const c = (await sourceRow()).id; const other = (await sourceRow()).id;
    const orphan = await runRow(a, { ageMin: 1, jobId: t.jobId, token: '00000000-0000-0000-0000-000000000001' }); // token que o job já não tem
    const live = await runRow(b, { ageMin: 120, jobId: t.jobId, token: t.token }); // dono com posse: nem (a) nem (b) (TO4)
    const legacy = await runRow(c, { ageMin: 61 });
    const otherLegacy = await runRow(other, { ageMin: 61 });
    expect(await runTx0(h.deps, t, a)).toEqual({ kind: 'committed', locked: 1, leaseLost: 1, stale: 0 });
    expect(await runTx0(h.deps, t, b)).toEqual({ kind: 'committed', locked: 1, leaseLost: 0, stale: 0 });
    expect(await runTx0(h.deps, t, c)).toEqual({ kind: 'committed', locked: 1, leaseLost: 0, stale: 1 });
    expect(await run(orphan)).toMatchObject({ status: 'failed', error_code: 'lease_lost', error_message: 'coleta interrompida: posse perdida' });
    expect(await run(live)).toMatchObject({ status: 'running', error_code: null });
    expect(await run(legacy)).toMatchObject({ status: 'failed', error_code: 'stale', error_message: 'coleta interrompida' });
    expect(await run(otherLegacy)).toMatchObject({ status: 'running' });
  });

  it('TO2: o mesmo corpo no caminho J (unidade tx0) e no D (withTransaction) dá o mesmo resultado; G do caminho D = padrão do protocolo', async () => {
    expect(DIRECT_PATH_ORPHAN_GRACE_SECONDS).toBe(DEFAULT_PROTOCOL_PARAMS.recoveryGraceSeconds);
    const h = units(P({ recoveryGraceSeconds: DIRECT_PATH_ORPHAN_GRACE_SECONDS }));
    const t = await ownedJob();
    const fixture = async () => {
      const s1 = (await sourceRow()).id; const s2 = (await sourceRow()).id; const s3 = (await sourceRow()).id;
      return { s: [s1, s2, s3], r: [await runRow(s1, { ageMin: 61 }), await runRow(s2, { ageMin: 59 }), await runRow(s3, { ageMin: 1, jobId: t.jobId, token: '00000000-0000-0000-0000-000000000002' })] };
    };
    const j = await fixture(); const d = await fixture();
    for (const s of j.s) expect((await runTx0(h.deps, t, s)).kind).toBe('committed');
    for (const s of d.s) await withTransaction((db) => releaseOrphanRunsForSource(db, s, DIRECT_PATH_ORPHAN_GRACE_SECONDS));
    const state = async (ids: string[]) => { const out: unknown[][] = []; for (const id of ids) { const x = await run(id); out.push([x.status, x.error_code, x.error_message]); } return out; };
    expect(await state(j.r)).toEqual([['failed', 'stale', 'coleta interrompida'], ['running', null, null], ['failed', 'lease_lost', 'coleta interrompida: posse perdida']]);
    expect(await state(d.r)).toEqual(await state(j.r));
  });

  it('55P03: run da fonte travada por outra sessão → ROLLBACK só da limpeza (nada escrito), desfecho não confirmado; não lança', async () => {
    const h = units(P({ lockTimeoutMs: 500 }));
    const t = await ownedJob();
    const src = (await sourceRow()).id;
    const legacy = await runRow(src, { ageMin: 61 });
    await holdLock('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [legacy]);
    expect(await runTx0(h.deps, t, src)).toEqual({ kind: 'not_committed', outcome: 'error', sqlstate: '55P03' });
    expect(await run(legacy)).toMatchObject({ status: 'running' });
    expect(h.cap.named('job.tx0_not_committed').some((e) => e.fields.sqlstate === '55P03' && e.fields.job_id === t.jobId)).toBe(true);
  });

  it('TO8: pelo handler (caminho J), a limpeza da TX0 fica confirmada mesmo com a TX1 seguinte falhando (posse perdida)', async () => {
    const h = units();
    const s = await collectingSource();
    const legacy = await runRow(s.id, { ageMin: 61 });
    const t = await ownedJob();
    const port = createIngestPort(h.deps, { jobId: t.jobId, token: '00000000-0000-0000-0000-000000000003' }).port; // token que não é o do job
    await expect(runSourceForJob(s.code, port)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await run(legacy)).toMatchObject({ status: 'failed', error_code: 'stale' });
    expect((await runsOf(s.id)).length).toBe(1); // nenhuma run criada
  });
});

/* ------------------------------------------------------------------------------------------------ TX1 */
describe('TX1 — S → 409 → fences do caminho J → INSERT com job_id e token (uma execução)', () => {
  it('TO6 (J): run criada com o job_id e o token da posse, started_at do servidor; sem upload nem referência', async () => {
    const h = units();
    const src = (await sourceRow()).id;
    const t = await ownedJob();
    const before = (await admin.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
    const r = await runTx1(h.deps, t, { sourceId: src, uploadId: null });
    if (r.kind !== 'created') throw new Error(r.kind);
    const rows = await runsOf(src);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: r.run.id, status: 'running', job_id: t.jobId, job_lease_token: t.token, feed_upload_id: null });
    expect((rows[0].started_at as Date).getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(r).toMatchObject({ asOf: null, regressive: false, priorReference: null });
  });

  it('fences: token trocado, job fora de running e lease vencido → LeaseLostError, nada escrito; 409 vem antes dos fences', async () => {
    const h = units();
    const cases: [{ status?: string; leaseOffsetS?: number }, boolean, 'token' | 'deadline'][] = [
      [{}, true, 'token'], [{ status: 'queued' }, false, 'token'], [{ leaseOffsetS: -1 }, false, 'deadline'],
    ];
    for (const [o, swapToken, fence] of cases) {
      const src = (await sourceRow()).id;
      const t = await ownedJob(o);
      const token = swapToken ? '00000000-0000-0000-0000-000000000004' : t.token;
      const e = await runTx1(h.deps, { jobId: t.jobId, token }, { sourceId: src, uploadId: null }).catch((x: unknown) => x);
      expect(e, JSON.stringify(o)).toBeInstanceOf(LeaseLostError);
      expect((e as LeaseLostError).fence).toBe(fence);
      expect(await runsOf(src)).toEqual([]);
    }
    // run running na fonte + token trocado: o 409 vence (a verificação vem antes dos fences)
    const src = (await sourceRow()).id;
    await runRow(src, { ageMin: 1 });
    const t = await ownedJob();
    await expect(runTx1(h.deps, { jobId: t.jobId, token: '00000000-0000-0000-0000-000000000005' }, { sourceId: src, uploadId: null })).rejects.toBeInstanceOf(RunConflictError);
    expect(await runsOf(src)).toHaveLength(1);
  });

  it('55P03 no lock da fonte (S) → erro conhecido, ROLLBACK, nenhuma run; o 409 do caminho D continua 409', async () => {
    const h = units(P({ lockTimeoutMs: 500 }));
    const src = await sourceRow();
    const t = await ownedJob();
    const lock = await holdLock('SELECT 1 FROM market_sources WHERE id = $1 FOR UPDATE', [src.id]);
    await expect(runTx1(h.deps, t, { sourceId: src.id, uploadId: null })).rejects.toMatchObject({ code: '55P03' });
    expect(await runsOf(src.id)).toEqual([]);
    await lock.query('ROLLBACK');
    // caminho D: run running na fonte → 409 na forma HTTP de sempre
    const s = await collectingSource();
    await runRow(s.id, { ageMin: 1 });
    await expect(runSource(s.code)).rejects.toMatchObject({ status: 409 });
  });
});

/* ------------------------------------------------------------------------------------------------ F-03 */
describe('Guarda F-03 na TX1 (§5.4): fonte não arquivo, caminho J', () => {
  it('TZ1: cada estado do conjunto fechado numa tentativa anterior do mesmo job → already_confirmed, sem INSERT nem escrita (TZ6)', async () => {
    const h = units();
    for (const [status, code] of CONFIRMED) {
      const src = (await sourceRow()).id;
      const t = await ownedJob();
      const prior = await runRow(src, { status, errorCode: code, jobId: t.jobId, token: '00000000-0000-0000-0000-000000000006' });
      const before = await runsOf(src);
      expect(await runTx1(h.deps, t, { sourceId: src, uploadId: null }), `${status}/${code}`).toEqual({ kind: 'already_confirmed' });
      expect(await runsOf(src)).toEqual(before);
      expect(await run(prior)).toMatchObject({ status, error_code: code });
    }
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  });

  it('TZ2: estados excluídos (failed com error, unavailable, timeout, lease_lost, shutdown, stale) → a guarda não dispara; run criada', async () => {
    const h = units();
    for (const [status, code] of EXCLUDED) {
      const src = (await sourceRow()).id;
      const t = await ownedJob();
      await runRow(src, { status, errorCode: code, jobId: t.jobId, token: '00000000-0000-0000-0000-000000000007' });
      const r = await runTx1(h.deps, t, { sourceId: src, uploadId: null });
      expect(r.kind, `${status}/${code}`).toBe('created');
      expect((await runsOf(src)).filter((x) => x.status === 'running')).toHaveLength(1);
    }
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  });

  it('TZ4: runs sem job_id, de outro job da mesma fonte e históricas do mesmo job: só a confirmada do próprio job dispara', async () => {
    const h = units();
    // sem job_id (caminho D ou anterior ao PR 4) e de outro job: confirmadas, mas não deste job → coleta segue
    const src = (await sourceRow()).id;
    const t = await ownedJob(); const other = await ownedJob();
    await runRow(src, { status: 'succeeded' });
    await runRow(src, { status: 'succeeded', jobId: other.jobId, token: other.token });
    await runRow(src, { status: 'failed', errorCode: 'error', jobId: t.jobId, token: '00000000-0000-0000-0000-000000000008' });
    expect((await runTx1(h.deps, t, { sourceId: src, uploadId: null })).kind).toBe('created');
    // várias runs históricas do mesmo job, uma confirmada entre falhas → dispara
    const src2 = (await sourceRow()).id;
    const t2 = await ownedJob();
    for (const [st, code] of [['failed', 'error'], ['partial', 'page_limit'], ['failed', 'timeout']] as const) await runRow(src2, { status: st, errorCode: code, jobId: t2.jobId, token: t2.token });
    expect(await runTx1(h.deps, t2, { sourceId: src2, uploadId: null })).toEqual({ kind: 'already_confirmed' });
    expect(await runsOf(src2)).toHaveLength(3);
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  });

  it('TZ1 pelo handler: job succeeded, nenhuma run nova, nada de ausência (missed_runs, last_seen_at, disponibilidade) e evento do D4-10', async () => {
    const info = vi.spyOn(logger, 'info');
    for (const [status, code] of CONFIRMED) {
      const r = runtime();
      const s = await collectingSource();
      // estado de partida pelo caminho D: um anúncio observado
      s.adapter.items = [{ externalId: 'A1' } as Partial<CandidateListing>];
      await runSource(s.code);
      const listing = async () => (await admin.query('SELECT observed_status, missed_runs, last_seen_at, updated_at FROM market_listings WHERE source_id = $1', [s.id])).rows;
      const l0 = await listing();
      s.adapter.items = [{ externalId: 'B1' } as Partial<CandidateListing>]; // se coletasse, A1 somaria uma ausência
      const job = (await admin.query(`INSERT INTO jobs (type, payload) VALUES ('market.ingest', $1) RETURNING id`, [JSON.stringify({ source: s.code })])).rows[0].id;
      await runRow(s.id, { status, errorCode: code, jobId: job, token: '00000000-0000-0000-0000-000000000009' }); // tentativa anterior confirmada
      const runs0 = await runsOf(s.id);
      expect(await r.runOneCycle()).toBe(true);
      expect((await admin.query('SELECT status FROM jobs WHERE id = $1', [job])).rows[0].status, `${status}/${code}`).toBe('succeeded');
      expect(await runsOf(s.id)).toEqual(runs0);
      expect(await listing()).toEqual(l0);
      expect(info.mock.calls.some(([o]) => (o as { event?: string; jobId?: string }).event === 'market.ingest_already_confirmed' && (o as { jobId?: string }).jobId === job)).toBe(true);
      await r.close(); harnesses.splice(harnesses.indexOf(r), 1);
    }
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  }, 60_000);
});

/* --------------------------------------------------------------------------------- feed de arquivo e TO5 */
describe('TX1 do feed de arquivo (caminho J): corpo da §8 dentro da TX1, CAS do upload, sem guarda F-03', () => {
  let adm: Session;
  beforeAll(async () => { adm = await register('Admin H2'); await makePlatformAdmin(adm.id); });
  const row = (id: string) => [id, 'car', 'Marca Feed', `Modelo ${id}`, '2021', '2022', '45000', '8990050', 'sim'].join(',');

  it('TO5: upload não elegível → nenhuma run; a limpeza feita na mesma TX1 é confirmada (retorno normal, sem ROLLBACK)', async () => {
    const h = units();
    const f = await feedSource(adm);
    const up = (await send(adm, f.id, [row(uniq('U'))])).uploadId as string;
    await admin.query("UPDATE market_feed_uploads SET status = 'superseded' WHERE id = $1", [up]);
    const legacy = await runRow(f.id, { ageMin: 61 });
    const t = await ownedJob();
    expect(await runTx1(h.deps, t, { sourceId: f.id, uploadId: up })).toEqual({ kind: 'upload_not_claimable' });
    expect(await run(legacy)).toMatchObject({ status: 'failed', error_code: 'stale' });
    expect(await runsOf(f.id)).toHaveLength(1);
    expect((await admin.query('SELECT status, run_id FROM market_feed_uploads WHERE id = $1', [up])).rows[0]).toEqual({ status: 'superseded', run_id: null });
  });

  it('TZ3 (parte da TX1): job com run confirmada e upload B ready → B é reivindicado (a guarda não se aplica); vínculo run → job e upload', async () => {
    const h = units();
    const f = await feedSource(adm);
    const t = await ownedJob();
    await runRow(f.id, { status: 'succeeded', jobId: t.jobId, token: t.token }); // A confirmado por este job
    const b = (await send(adm, f.id, [row(uniq('B'))])).uploadId as string;
    const r = await runTx1(h.deps, t, { sourceId: f.id, uploadId: b });
    if (r.kind !== 'created') throw new Error(r.kind);
    expect(await run(r.run.id)).toMatchObject({ status: 'running', job_id: t.jobId, job_lease_token: t.token });
    expect((await admin.query('SELECT status, run_id FROM market_feed_uploads WHERE id = $1', [b])).rows[0]).toEqual({ status: 'ready', run_id: r.run.id });
  });

  it('feed de arquivo: a órfã do caminho J é liberada dentro da TX1 antes da verificação de run running; com run running, 409 e nada escrito', async () => {
    const h = units();
    const f = await feedSource(adm);
    const up = (await send(adm, f.id, [row(uniq('C'))])).uploadId as string;
    const t = await ownedJob();
    const orphan = await runRow(f.id, { ageMin: 1, jobId: t.jobId, token: '00000000-0000-0000-0000-00000000000a' });
    const r = await runTx1(h.deps, t, { sourceId: f.id, uploadId: up });
    expect(r.kind).toBe('created');
    expect(await run(orphan)).toMatchObject({ status: 'failed', error_code: 'lease_lost' });
    // agora há run running (a recém-criada, viva): nova TX1 com o mesmo upload → 409, ROLLBACK, nada escrito
    const before = await runsOf(f.id);
    await expect(runTx1(h.deps, t, { sourceId: f.id, uploadId: up })).rejects.toBeInstanceOf(RunConflictError);
    expect(await runsOf(f.id)).toEqual(before);
    expect((await admin.query('SELECT run_id FROM market_feed_uploads WHERE id = $1', [up])).rows[0].run_id).toBe(r.kind === 'created' ? r.run.id : null);
  });
});

/* ------------------------------------------------------------------------------------------------ porto do ctx */
describe('Porto do ctx (D4-8): o handler market.ingest usa o caminho J; o caminho D cria run sem job', () => {
  let adm: Session;
  beforeAll(async () => { adm = await register('Admin H2b'); await makePlatformAdmin(adm.id); });

  it('TO6: fonte não arquivo e feed de arquivo pelo handler → run com o job_id e o token da posse; pelo caminho D → os dois nulos; nunca combinação inconsistente', async () => {
    // token da posse lido durante o handler (antes da revogação)
    const tokens = new Map<string, string>();
    const realIngest = handlerFor('market.ingest')!;
    const wrapped = runtimeHarness({ params: P(), handlers: (type) => type === 'market.ingest' ? async (p, ctx) => {
      tokens.set(ctx.jobId, (await pool.query('SELECT lease_token FROM jobs WHERE id = $1', [ctx.jobId])).rows[0].lease_token);
      expect(ctx.ingest.path).toBe('J');
      expect(ctx.ingest.jobId).toBe(ctx.jobId);
      await realIngest(p, ctx);
    } : undefined });
    harnesses.push(wrapped);
    // não arquivo
    const s = await collectingSource();
    s.adapter.items = [{ externalId: 'N1' } as Partial<CandidateListing>];
    const j1 = (await admin.query(`INSERT INTO jobs (type, payload) VALUES ('market.ingest', $1) RETURNING id`, [JSON.stringify({ source: s.code })])).rows[0].id;
    expect(await wrapped.runOneCycle()).toBe(true);
    // feed de arquivo (o envio enfileira o job :upload)
    const f = await feedSource(adm);
    await send(adm, f.id, [['F1', 'car', 'Marca Feed', 'Modelo F1', '2021', '2022', '45000', '8990050', 'sim'].join(',')]);
    const j2 = (await admin.query("SELECT id FROM jobs WHERE type = 'market.ingest' AND payload->>'source' = $1", [f.code])).rows[0].id;
    expect(await wrapped.runOneCycle()).toBe(true);
    for (const [src, job] of [[s.id, j1], [f.id, j2]] as const) {
      expect((await admin.query('SELECT status FROM jobs WHERE id = $1', [job])).rows[0].status).toBe('succeeded');
      const rows = await runsOf(src);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'succeeded', job_id: job, job_lease_token: tokens.get(job) });
      expect(tokens.get(job)).toMatch(/^[0-9a-f-]{36}$/);
    }
    // caminho D: sem ctx, run sem job
    const d = await collectingSource();
    const res = await runSource(d.code);
    expect(await run(res.runId)).toMatchObject({ job_id: null, job_lease_token: null });
    expect((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs WHERE (job_id IS NULL) <> (job_lease_token IS NULL)')).rows[0].n).toBe(0);
  }, 60_000);

  it('o handler sem o porto do ctx falha antes de qualquer acesso (nunca cai no caminho D)', async () => {
    const s = await collectingSource();
    const h = handlerFor('market.ingest')!;
    await expect(h({ source: s.code }, { jobId: 'x', attempt: 1, signal: new AbortController().signal } as never)).rejects.toThrow(/caminho J/);
    expect(await runsOf(s.id)).toEqual([]);
  });
});
