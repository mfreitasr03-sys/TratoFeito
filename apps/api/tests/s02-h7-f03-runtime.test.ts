/**
 * S0.2 PR 4, H7 — critérios F-03 de recuperação e concorrência (TG7, TZ7, TZ8, TZ9) e TO3, pelo runtime e pelas
 * unidades, sempre conferindo estado persistido (runs, jobs, tokens, uploads, `missed_runs`, `last_seen_at`).
 *
 * - TG7 (item (ii) da §5.4): processo morto depois da TX3 confirmada (ou conclusão sem efeito) → lease vencido →
 *   recuperação (R-b) → tentativa seguinte: em fonte não arquivo, a guarda encontra a run confirmada (nenhuma run
 *   nova, indicadores inalterados) e o job termina `succeeded`; em feed de arquivo, o upload confirmado não é
 *   reprocessado ("nada a coletar", `succeeded`). Difere do TG6 (H3): lá a conclusão do encerramento tem efeito;
 *   aqui ela falta e quem resolve é a recuperação + a guarda.
 * - TZ7: concorrência entre a TX3 antiga, a revogação (troca de posse) e a nova TX1. (A) TX3 antiga pausada pelo
 *   gatilho de teste no `UPDATE` da run, já além do fence (2): a posse troca durante a pausa e a TX3 ainda assim
 *   confirma (o fence (2) é o ponto de linearização); a nova TX1 vê a guarda. (B) TX3 antiga travada no fence (1)
 *   por um lock na run: a posse troca antes do fence (2) → `lost`; a nova TX1 cria a sua run e confirma. Nos dois:
 *   nunca duas runs confirmadas do mesmo job (TZ6).
 * - TZ8: 409 antes da guarda até `dead`. J1 confirma a TX3 e perde o lease antes da conclusão; J2 (outro job
 *   legítimo) mantém uma run `running` na mesma fonte; cada tentativa restante de J1 recebe 409 antes dos fences
 *   e da guarda (nenhuma run nova de J1, `attempts` +1, `run_at` pelo backoff `LEAST(30·2^(attempts−1), 21600)` s)
 *   até `dead`, com o estado RC-2 conferido nas colunas (sem a consulta do PR 6): `claimed_at` preenchido, run
 *   confirmada de J1 com `started_at < claimed_at` e nenhuma run de J1 com `started_at >= claimed_at`. O 409 é o
 *   `RunConflictError` (`status` 409; o `last_error` do job guarda a mensagem dele — a forma persistida do erro).
 * - TZ9: como o TZ8, mas J2 conclui a sua run antes de J1 esgotar as tentativas: a tentativa seguinte de J1
 *   alcança a guarda e termina `succeeded` sem run nova.
 * - TO3: TX1 com `lock_timeout` → 409 e retry (matriz §2.1, linha 8; §2, "Liberação de órfã": TX1 com LT → `55P03`
 *   → conflito e nova tentativa com backoff): a liberação de órfã dentro da TX1 (feed de arquivo) espera além do
 *   LT por uma run travada por outra sessão → a tentativa falha sem escrever nada (upload `ready`, órfã `running`,
 *   nenhuma run nova) e o job é reenfileirado; liberado o lock, a tentativa seguinte confirma e ingere o upload.
 * - TZ8-H (duas réplicas reais) é variante de homologação: NÃO executada aqui; registrada como pendência externa
 *   no CHANGELOG/ROADMAP do PR 4, sem contar como concluída.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { registerMarketHandlers } from '../src/modules/market-radar/jobs.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import { RunConflictError, type Tx3Request } from '../src/shared/ingest-port.js';
import { clearHandlers } from '../src/shared/jobs.js';
import { runTx0, runTx1, runTx3 } from '../src/worker/protocol/units/ingest.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, type Session } from './helpers.js';
import { smallParams } from './support/protocol-env.js';
import { runtimeHarness, type RuntimeHarness } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
const units = (params = P()) => { const h = unitsHarness({ params }); closers.push(h); return h; };
const runtime = (params = P()) => { const r = runtimeHarness({ params }); closers.push(r); return r; };

beforeAll(async () => {
  admin = await adminClient();
  // gatilho de teste do H7: pausa (pg_sleep) no UPDATE da run indicada (TZ7-A)
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h7_ctl (run_id uuid PRIMARY KEY, sleep_s float8 NOT NULL DEFAULT 0)');
  await admin.query('GRANT SELECT ON public.tf_test_h7_ctl TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h7_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h7_ctl WHERE run_id = OLD.id;
      IF FOUND AND c.sleep_s > 0 THEN PERFORM pg_sleep(c.sleep_s); END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h7_ctl ON public.market_ingestion_runs');
  await admin.query('CREATE TRIGGER tf_test_h7_ctl BEFORE UPDATE ON public.market_ingestion_runs FOR EACH ROW EXECUTE FUNCTION public.tf_test_h7_ctl()');
  clearHandlers();
  registerMarketHandlers();
});
afterAll(async () => {
  clearHandlers();
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h7_ctl ON public.market_ingestion_runs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h7_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h7_ctl');
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h7_ctl'); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of closers.splice(0).reverse()) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

/* ------------------------------------------------------------------------------------------------ fixtures */
let seq = 0;
async function sourceRow(runnable = true): Promise<{ id: string; code: string }> {
  const code = `s02h7-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H7', 'partner_feed', $2, 'contrato sintético de teste', $3, $4) RETURNING id`,
    [code, runnable ? 'approved' : 'unverified', JSON.stringify({ store: runnable, display: true, aggregate: true, redistribute: false }), runnable])).rows[0].id;
  touched.push(id);
  return { id, code };
}
class Fake implements MarketSourceAdapter {
  items: Partial<CandidateListing>[] = [];
  constructor(public code: string) {}
  async fetchPage(): Promise<Page> { return { items: this.items, nextCursor: null }; }
  normalize(raw: unknown): CandidateListing {
    return { category: 'car', brand: 'Marca H7', model: 'Modelo H7', version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000,
      fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...(raw as Partial<CandidateListing>) } as CandidateListing;
  }
}
async function collectingSource() {
  const s = await sourceRow(true);
  const a = new Fake(s.code);
  registerAdapter(s.code, () => a); adapters.push(s.code);
  return { ...s, adapter: a };
}
/** Fonte não arquivo com um anúncio observado (coleta D anterior), `last_seen_at` envelhecido para a ausência contar. */
async function sourceWithListing() {
  const s = await collectingSource();
  s.adapter.items = [{ externalId: 'A1' } as Partial<CandidateListing>];
  await runSource(s.code);
  await admin.query("UPDATE market_listings SET last_seen_at = last_seen_at - interval '1 minute' WHERE source_id = $1", [s.id]);
  return s;
}
const listings = async (src: string) => (await admin.query('SELECT external_id, observed_status, missed_runs, last_seen_at, updated_at FROM market_listings WHERE source_id = $1 ORDER BY external_id', [src])).rows;
const runsOf = async (src: string) => (await admin.query('SELECT id, status, error_code, job_id, job_lease_token, started_at FROM market_ingestion_runs WHERE source_id = $1 ORDER BY started_at, id', [src])).rows;
const jobState = async (id: string) => (await admin.query('SELECT status, attempts, max_attempts, lease_token, claimed_at, finished_at, last_error, run_at FROM jobs WHERE id = $1', [id])).rows[0];
/** Job de coleta com posse válida (running, token, lease no futuro), como uma tentativa já reivindicada.
 * `locked_at > claimed_at`: é a evidência de início confirmado (o batimento inicial move `locked_at`); sem ela,
 * a recuperação trataria o job como devolução antes do início (prestart) e devolveria a tentativa. */
async function ownedIngestJob(code: string, o: { attempts?: number; maxAttempts?: number; leaseS?: number } = {}): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, max_attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', $1, 'running', $2, $3, gen_random_uuid(), clock_timestamp() + make_interval(secs => $4),
             clock_timestamp() - interval '2 seconds', clock_timestamp() - interval '1 second', 'h7')
     RETURNING id, lease_token`,
    [JSON.stringify({ source: code }), o.attempts ?? 1, o.maxAttempts ?? 5, o.leaseS ?? 60])).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
/** Job de coleta enfileirado (para o runtime reivindicar). */
async function queuedIngestJob(code: string, o: { attempts?: number; maxAttempts?: number } = {}): Promise<string> {
  return (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, max_attempts, run_at) VALUES ('market.ingest', $1, 'queued', $2, $3, clock_timestamp() - interval '1 second') RETURNING id`,
    [JSON.stringify({ source: code }), o.attempts ?? 0, o.maxAttempts ?? 5])).rows[0].id;
}
const COUNTERS = { seen: 3, created: 2, updated: 1, priceChanges: 0, rejected: 0 };
const req = (runId: string, over: Partial<Tx3Request> = {}): Tx3Request => ({ runId, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
  counters: COUNTERS, upload: null, absences: null, retry: null, ...over });
/** TZ6: no máximo uma run confirmada por job (conjunto fechado da §5.3), em todas as fontes. */
async function maxConfirmedPerJob(): Promise<number> {
  return (await admin.query(`SELECT coalesce(max(n), 0)::int AS m FROM (SELECT count(*) AS n FROM market_ingestion_runs WHERE job_id IS NOT NULL AND (status = 'succeeded'
    OR (status = 'partial' AND error_code IN ('page_limit','rate_limited')) OR (status = 'failed' AND error_code IN ('all_rejected','empty_response'))) GROUP BY job_id) x`)).rows[0].m;
}
/** Tentativa 1 que confirma a TX3 (fonte não arquivo, com ausências) e "morre" antes da conclusão: devolve o baseline. */
async function confirmedAttempt(h: UnitsHarness, s: { id: string }, job: { jobId: string; token: string }) {
  const r1 = await runTx1(h.deps, job, { sourceId: s.id, uploadId: null });
  if (r1.kind !== 'created') throw new Error(r1.kind);
  expect(await runTx3(h.deps, job, req(r1.run.id, { complete: true, absences: { sourceId: s.id, startedAt: r1.run.started_at, threshold: 5 } })))
    .toMatchObject({ state: 'confirmed' });
  return r1.run;
}
const ageRunAt = (id: string) => admin.query("UPDATE jobs SET run_at = clock_timestamp() - interval '1 second' WHERE id = $1", [id]);
async function waitsOn(app: string, ev: 'Lock' | 'PgSleep', ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const col = ev === 'Lock' ? "wait_event_type = 'Lock'" : "wait_event = 'PgSleep'";
    const n = (await admin.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND ${col}`, [app])).rows[0].n;
    if (n > 0) return true;
    await sleep(20);
  }
  return false;
}

/* ------------------------------------------------------------------------------------------------ TG7 */
describe('TG7 — recuperação sem conclusão efetiva: a tentativa seguinte resolve pela guarda (item (ii))', () => {
  it('fonte não arquivo: TX3 confirmada, processo morto, recuperação (R-b) → guarda → succeeded, sem run nova, indicadores inalterados', async () => {
    const r = runtime();
    const s = await sourceWithListing();
    const job = await ownedIngestJob(s.code, { attempts: 1, maxAttempts: 5 });
    const h = units();
    await confirmedAttempt(h, s, job);
    const l1 = await listings(s.id);
    const runs1 = await runsOf(s.id);
    expect(l1[0].missed_runs).toBe(1); // a ausência da TX3 confirmada, uma única vez

    await ageLease(admin, job.jobId, 60); // processo morto: o lease vence sem conclusão
    expect(await r.recoverNow()).toMatchObject({ kind: 'done' });
    expect(await jobState(job.jobId)).toMatchObject({ status: 'queued', attempts: 1, lease_token: null }); // (R-b): attempts inalterado

    await ageRunAt(job.jobId);
    expect(await r.runOneCycle()).toBe(true);
    expect(await jobState(job.jobId)).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect(await runsOf(s.id)).toEqual(runs1); // nenhuma run nova
    expect(await listings(s.id)).toEqual(l1); // missed_runs e last_seen_at sem nova mudança
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  }, 60_000);

  it('feed de arquivo: TX3 confirmada (upload ingested), processo morto, recuperação → "nada a coletar" e succeeded; upload não reprocessado', async () => {
    const r = runtime();
    const adm: Session = await register('Admin H7 TG7'); await makePlatformAdmin(adm.id);
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [['F1', 'car', 'Marca Feed', 'Modelo F1', '2021', '2022', '45000', '8990050', 'sim'].join(',')])).uploadId as string;
    const jobId = (await admin.query("SELECT id FROM jobs WHERE type = 'market.ingest' AND payload->>'source' = $1", [f.code])).rows[0].id as string;
    // a tentativa 1 reivindica e confirma pela unidade, como o handler faria, e morre antes da conclusão
    const t = (await admin.query(`UPDATE jobs SET status = 'running', attempts = 1, lease_token = gen_random_uuid(),
      lease_expires_at = clock_timestamp() + interval '60 seconds', claimed_at = clock_timestamp() - interval '2 seconds',
      locked_at = clock_timestamp() - interval '1 second', locked_by = 'h7'
      WHERE id = $1 RETURNING lease_token`, [jobId])).rows[0].lease_token as string;
    const h = units();
    const r1 = await runTx1(h.deps, { jobId, token: t }, { sourceId: f.id, uploadId: up });
    if (r1.kind !== 'created') throw new Error(r1.kind);
    expect(await runTx3(h.deps, { jobId, token: t }, req(r1.run.id, { upload: { id: up, ingested: true } }))).toMatchObject({ state: 'confirmed' });
    expect((await admin.query('SELECT status FROM market_feed_uploads WHERE id = $1', [up])).rows[0].status).toBe('ingested');

    await ageLease(admin, jobId, 60);
    expect(await r.recoverNow()).toMatchObject({ kind: 'done' });
    expect(await jobState(jobId)).toMatchObject({ status: 'queued', attempts: 1, lease_token: null });
    await ageRunAt(jobId);
    expect(await r.runOneCycle()).toBe(true);
    expect(await jobState(jobId)).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await runsOf(f.id)).map((x) => x.id)).toEqual([r1.run.id]); // nenhuma run nova
    expect((await admin.query('SELECT status, run_id FROM market_feed_uploads WHERE id = $1', [up])).rows[0]).toEqual({ status: 'ingested', run_id: r1.run.id });
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------ TZ7 */
describe('TZ7 — concorrência: TX3 antiga × revogação (troca de posse) × nova TX1; nunca duas confirmadas do job (TZ6)', () => {
  it('(A) TX3 antiga além do fence (2) quando a posse troca: confirma; a nova TX1 vê a guarda (already_confirmed)', async () => {
    // timeouts folgados: a TX3 fica ~2 s suspensa no gatilho (o default de 1 s a abortaria com 57014)
    const h = units(P({ statementTimeoutMs: 10_000, idleInTxTimeoutMs: 15_000 }));
    const s = await sourceRow();
    const job = await ownedIngestJob(s.code, { attempts: 1 });
    const r1 = await runTx1(h.deps, job, { sourceId: s.id, uploadId: null });
    if (r1.kind !== 'created') throw new Error(r1.kind);
    await admin.query('INSERT INTO public.tf_test_h7_ctl (run_id, sleep_s) VALUES ($1, 2)', [r1.run.id]);
    const p = runTx3(h.deps, job, req(r1.run.id));
    p.catch(() => undefined);
    expect(await waitsOn(h.app, 'PgSleep')).toBe(true); // a TX3 está no UPDATE da run, além dos fences
    // revogação e novo claim (outro worker): token novo, claimed_at novo — não espera a TX3 (KEY SHARE não conflita)
    const t2 = (await admin.query(`UPDATE jobs SET lease_token = gen_random_uuid(), claimed_at = clock_timestamp(), attempts = 2 WHERE id = $1 RETURNING lease_token`, [job.jobId])).rows[0].lease_token as string;
    expect(await p).toMatchObject({ state: 'confirmed', via: 'committed' });
    expect((await runsOf(s.id)).map((x) => [x.status, x.error_code])).toEqual([['succeeded', null]]);
    // a nova TX1 (posse nova) vê o resultado: a guarda responde, sem INSERT
    expect(await runTx1(h.deps, { jobId: job.jobId, token: t2 }, { sourceId: s.id, uploadId: null })).toEqual({ kind: 'already_confirmed' });
    expect(await runsOf(s.id)).toHaveLength(1);
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  }, 60_000);

  it('(B) posse troca antes do fence (2): a TX3 antiga perde (lost); a TX0 da nova tentativa libera a antiga e a TX1 cria e confirma a sua', async () => {
    const h = units();
    const s = await sourceRow();
    const job = await ownedIngestJob(s.code, { attempts: 1 });
    const r1 = await runTx1(h.deps, job, { sourceId: s.id, uploadId: null });
    if (r1.kind !== 'created') throw new Error(r1.kind);
    const lock = await adminClient('tf_test_lock'); extra.push(lock);
    await lock.query('BEGIN'); await lock.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [r1.run.id]);
    const p = runTx3(h.deps, job, req(r1.run.id));
    p.catch(() => undefined);
    expect(await waitsOn(h.app, 'Lock')).toBe(true); // a TX3 espera no fence (1)
    const t2 = (await admin.query(`UPDATE jobs SET lease_token = gen_random_uuid(), claimed_at = clock_timestamp(), attempts = 2 WHERE id = $1 RETURNING lease_token`, [job.jobId])).rows[0].lease_token as string;
    await lock.query('ROLLBACK');
    expect(await p).toMatchObject({ state: 'lost', detail: 'job_fence' });
    // fluxo real da nova tentativa: a TX0 libera a run antiga pela regra (a) ANTES da TX1
    // (sem ela, a TX1 receberia o 409 da run ainda running — é o cenário do TZ8)
    expect(await runTx0(h.deps, { jobId: job.jobId, token: t2 }, s.id)).toMatchObject({ kind: 'committed', leaseLost: 1 });
    // a nova tentativa coleta normalmente (a guarda não dispara: nada confirmado) e confirma
    const r2 = await runTx1(h.deps, { jobId: job.jobId, token: t2 }, { sourceId: s.id, uploadId: null });
    if (r2.kind !== 'created') throw new Error(r2.kind);
    expect(await runTx3(h.deps, { jobId: job.jobId, token: t2 }, req(r2.run.id))).toMatchObject({ state: 'confirmed' });
    const rows = await runsOf(s.id);
    expect(rows.map((x) => [x.id === r1.run.id ? 'antiga' : 'nova', x.status, x.error_code])).toEqual([['antiga', 'failed', 'lease_lost'], ['nova', 'succeeded', null]]);
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------ TZ8/TZ9 */
describe('TZ8/TZ9 — 409 antes da guarda (fonte não arquivo, J2 com run running na mesma fonte)', () => {
  /** J1 com a TX3 confirmada e o lease perdido; J2 legítimo com uma run `running` mantida. Baseline persistido. */
  async function setup409(r: RuntimeHarness, maxAttempts: number) {
    const s = await sourceWithListing();
    const j1 = await ownedIngestJob(s.code, { attempts: 1, maxAttempts });
    const h = units();
    const confirmed = await confirmedAttempt(h, s, j1);
    const j2 = await ownedIngestJob(s.code, { attempts: 1, maxAttempts: 5, leaseS: 3600 });
    const r2 = await runTx1(h.deps, j2, { sourceId: s.id, uploadId: null });
    if (r2.kind !== 'created') throw new Error(r2.kind);
    const l1 = await listings(s.id);
    await ageLease(admin, j1.jobId, 60); // J1 perde o lease antes da conclusão
    expect(await r.recoverNow()).toMatchObject({ kind: 'done' });
    expect(await jobState(j1.jobId)).toMatchObject({ status: 'queued', attempts: 1, lease_token: null });
    return { s, j1, j2, h, confirmed, j2Run: r2.run, l1 };
  }

  it('TZ8: cada tentativa restante recebe 409 (sem run nova, attempts +1, backoff) até dead; estado RC-2 nas colunas', async () => {
    const r = runtime();
    const { s, j1, j2, confirmed, j2Run, l1 } = await setup409(r, 3);
    // o 409 na forma do erro: RunConflictError com status 409 (a TX1 nem chega aos fences)
    const probe = await ownedIngestJob(s.code, { attempts: 1 });
    await expect(runTx1(units().deps, probe, { sourceId: s.id, uploadId: null })).rejects.toMatchObject({ name: 'RunConflictError', status: 409 });

    for (const attempts of [2, 3]) {
      await ageRunAt(j1.jobId);
      expect(await r.runOneCycle()).toBe(true);
      const j = await jobState(j1.jobId);
      expect(j.attempts).toBe(attempts);
      expect(j.last_error).toBe('Já existe uma coleta em andamento para esta fonte.');
      // nenhuma run nova de J1 em nenhuma tentativa
      expect((await runsOf(s.id)).filter((x) => x.job_id === j1.jobId).map((x) => x.id)).toEqual([confirmed.id]);
      if (attempts < 3) {
        expect(j.status).toBe('queued');
        const backoffS = Number((await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp()) AS s FROM jobs WHERE id = $1', [j1.jobId])).rows[0].s);
        expect(backoffS).toBeGreaterThan(50); // LEAST(30·2^(2−1), 21600) = 60 s
        expect(backoffS).toBeLessThanOrEqual(61);
      }
    }
    const j = await jobState(j1.jobId);
    expect(j.status).toBe('dead');
    expect(j.finished_at).not.toBeNull();
    // RC-2 conferido nas colunas (sem a consulta do PR 6): claimed_at preenchido; a confirmada é de tentativa
    // anterior à reivindicação final; nenhuma run de J1 da tentativa final em diante
    expect(j.claimed_at).not.toBeNull();
    const rc2 = (await admin.query(`SELECT
      (SELECT count(*)::int FROM market_ingestion_runs WHERE job_id = $1 AND started_at < $2 AND (status = 'succeeded'
        OR (status = 'partial' AND error_code IN ('page_limit','rate_limited')) OR (status = 'failed' AND error_code IN ('all_rejected','empty_response')))) AS confirmed_before,
      (SELECT count(*)::int FROM market_ingestion_runs WHERE job_id = $1 AND started_at >= $2) AS any_from_final`,
      [j1.jobId, j.claimed_at])).rows[0];
    expect(rc2).toEqual({ confirmed_before: 1, any_from_final: 0 });
    // J2 intacto e não liberado; indicadores sem mudança causada por J1
    expect((await runsOf(s.id)).find((x) => x.id === j2Run.id)).toMatchObject({ status: 'running', job_id: j2.jobId });
    expect(await jobState(j2.jobId)).toMatchObject({ status: 'running' });
    expect(await listings(s.id)).toEqual(l1);
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  }, 60_000);

  it('TZ9: J2 conclui antes de J1 esgotar: a tentativa seguinte alcança a guarda e J1 termina succeeded sem run nova', async () => {
    const r = runtime();
    const { s, j1, j2, h, confirmed, j2Run, l1 } = await setup409(r, 5);
    await ageRunAt(j1.jobId);
    expect(await r.runOneCycle()).toBe(true);
    expect(await jobState(j1.jobId)).toMatchObject({ status: 'queued', attempts: 2, last_error: 'Já existe uma coleta em andamento para esta fonte.' });
    // J2 conclui a sua run (TX3 do próprio dono)
    expect(await runTx3(h.deps, j2, req(j2Run.id))).toMatchObject({ state: 'confirmed' });
    await ageRunAt(j1.jobId);
    expect(await r.runOneCycle()).toBe(true);
    expect(await jobState(j1.jobId)).toMatchObject({ status: 'succeeded', attempts: 3 });
    expect((await runsOf(s.id)).filter((x) => x.job_id === j1.jobId).map((x) => x.id)).toEqual([confirmed.id]); // nenhuma run nova de J1
    expect((await runsOf(s.id)).find((x) => x.id === j2Run.id)).toMatchObject({ status: 'succeeded' }); // a de J2, intacta
    expect((await runsOf(s.id)).find((x) => x.id === confirmed.id)).toMatchObject({ status: 'succeeded' }); // a confirmada de J1, intacta
    expect(await listings(s.id)).toEqual(l1);
    expect(await maxConfirmedPerJob()).toBeLessThanOrEqual(1);
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------ TO3 */
describe('TO3 — TX1 com lock_timeout → conflito e retry com backoff (feed de arquivo, liberação de órfã dentro da TX1)', () => {
  it('a tentativa falha sem escrever (55P03 no LT) e é reenfileirada; liberado o lock, a seguinte ingere o upload e libera a órfã', async () => {
    const adm: Session = await register('Admin H7 TO3'); await makePlatformAdmin(adm.id);
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [['T1', 'car', 'Marca Feed', 'Modelo T1', '2021', '2022', '45000', '8990050', 'sim'].join(',')])).uploadId as string;
    const jobId = (await admin.query("SELECT id FROM jobs WHERE type = 'market.ingest' AND payload->>'source' = $1", [f.code])).rows[0].id as string;
    // órfã da regra (a): run running de um job já encerrado (sem a posse), na mesma fonte
    const dummy = (await admin.query("INSERT INTO jobs (type, payload, status, finished_at) VALUES ('market.ingest', '{}', 'succeeded', clock_timestamp()) RETURNING id")).rows[0].id;
    const orphan = (await admin.query(`INSERT INTO market_ingestion_runs (source_id, status, started_at, job_id, job_lease_token)
      VALUES ($1, 'running', clock_timestamp() - interval '1 minute', $2, '00000000-0000-0000-0000-000000000003') RETURNING id`, [f.id, dummy])).rows[0].id as string;
    // outra sessão segura a órfã em FOR SHARE: a liberação da TX1 (FOR UPDATE, com espera) estoura o LT
    const lock = await adminClient('tf_test_lock'); extra.push(lock);
    await lock.query('BEGIN'); await lock.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR SHARE', [orphan]);

    const r = runtime(P({ lockTimeoutMs: 400 }));
    expect(await r.runOneCycle()).toBe(true);
    const j1 = await jobState(jobId);
    expect(j1).toMatchObject({ status: 'queued', attempts: 1 }); // falhou e foi reenfileirado (retry), não morreu
    expect(String(j1.last_error)).toContain('lock timeout');
    expect((await admin.query('SELECT status FROM market_feed_uploads WHERE id = $1', [up])).rows[0].status).toBe('ready');
    expect((await runsOf(f.id)).map((x) => x.id)).toEqual([orphan]); // nenhuma run nova; a órfã continua running

    await lock.query('ROLLBACK');
    await ageRunAt(jobId);
    expect(await r.runOneCycle()).toBe(true);
    expect(await jobState(jobId)).toMatchObject({ status: 'succeeded', attempts: 2 });
    expect((await admin.query('SELECT status FROM market_feed_uploads WHERE id = $1', [up])).rows[0].status).toBe('ingested');
    const rows = await runsOf(f.id);
    expect(rows.find((x) => x.id === orphan)).toMatchObject({ status: 'failed', error_code: 'lease_lost' }); // liberada pela TX1 que confirmou
    expect(rows.filter((x) => x.status === 'succeeded')).toHaveLength(1);
  }, 60_000);
});
