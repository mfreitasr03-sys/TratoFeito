/**
 * S0.2 PR 4, H7 — TQ4 (política de novas tentativas da §3.4) e TD1–TD2 (deadlocks da matriz de concorrência, §2.1).
 * Estado persistido conferido em todos os casos (runs, jobs, anúncios, mudanças, métricas).
 *
 * - TQ4: (a) o contador de uma unidade soma TODOS os erros contáveis (`40P01` + `55P03` na mesma TX3: 2 + 2 = 4
 *   execuções e desiste — nem 4 de cada, nem contador por código); (b) o contador é POR UNIDADE: dois lotes
 *   consecutivos com 3 falhas contáveis cada NÃO desistem (o segundo lote começa do zero) e um lote com 4 falhas
 *   desiste (TX-F com `error`); (c) orçamento esgotado na TX-F → `gave_up` sem escrever: a run fica `running`, o
 *   upload `ready` e as linhas brutas preservadas, e a run é liberada depois pela regra (a) quando o job perde a
 *   posse; (d) nenhuma execução toca job/run de outro dono (o lote que desiste não altera a run vizinha).
 *   Os pontos já cobertos antes do H7 (contagem simples por unidade, `57014` fora, desconhecido sem refazer)
 *   estão no H3 (TX3), no H4 (TX2) e no H5 (TX-F); aqui entram só as combinações que faltavam.
 * - TD1: deadlock REAL entre fontes pelo `assignGroup` (matriz §2.1, linha 17): duas coletas concorrentes cujos
 *   lotes atualizam anúncios de grupo cruzado em ordem inversa → `40P01` numa delas → a unidade repete dentro do
 *   orçamento e confirma; dados, contadores da run e telemetria (`market_run_metrics`, alimentada pelo `RunProbe`)
 *   exatos, sem contagem dupla da execução refeita.
 * - TD2: nos pares da matriz que compartilham L sem ciclo possível (TX2 de uma fonte × TX3 da outra, nos dois
 *   sentidos, com o grupo cruzado aberto), nenhum deadlock ocorre: uma execução por unidade (sem nova tentativa),
 *   tudo confirmado e o grupo consistente. O único ciclo possível da matriz é o da linha 17 (TD1); os demais
 *   pares estão cobertos pelas suítes TF/TJ/TO dos H2–H5.
 *
 * Gatilho de teste próprio (`tf_test_h7b_ctl`, em `market_listings`): por (fonte, external_id), pausa (`sleep_s`),
 * espera (`hold`, laço enquanto a linha de controle pedir) e falha injetada (`fail_code` nas primeiras
 * `fail_first_n` execuções, contadas na própria linha de controle).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { runSourceForJob } from '../src/modules/market-radar/ingestion.service.js';
import { normalizeCandidate } from '../src/modules/market-radar/normalize.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import type { RunCounters, Tx2Item, TxfRequest } from '../src/shared/ingest-port.js';
import { TX2_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-batch.js';
import { TX3_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-finalize.js';
import { createIngestPort, runTx0, runTx1, runTx2, runTx3, runTxf } from '../src/worker/protocol/units/ingest.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, type Session } from './helpers.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const extra: pg.Client[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, statementTimeoutMs: 20_000, idleInTxTimeoutMs: 25_000, ...over });
const units = (params = P()) => { const h = unitsHarness({ role: 'app', params }); closers.push(h); return h; };
const ZERO = () => 0;

beforeAll(async () => {
  admin = await adminClient();
  await admin.query(`CREATE TABLE IF NOT EXISTS public.tf_test_h7b_ctl (source_id uuid NOT NULL, external_id text NOT NULL,
    sleep_s float8 NOT NULL DEFAULT 0, hold boolean NOT NULL DEFAULT false, fail_code text, fail_first_n int NOT NULL DEFAULT 0,
    seq_name text, PRIMARY KEY (source_id, external_id))`);
  await admin.query('GRANT SELECT, UPDATE ON public.tf_test_h7b_ctl TO PUBLIC');
  // A contagem das falhas é por SEQUÊNCIA (nextval não é transacional): um contador em coluna seria desfeito pelo
  // rollback do lote e a falha se repetiria para sempre — foi o defeito da primeira versão deste gatilho.
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h7b_ctl() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE c record; f bigint;
    BEGIN
      SELECT * INTO c FROM public.tf_test_h7b_ctl WHERE source_id = NEW.source_id AND external_id = NEW.external_id;
      IF NOT FOUND THEN RETURN NEW; END IF;
      IF c.sleep_s > 0 THEN PERFORM pg_sleep(c.sleep_s); END IF;
      IF c.hold THEN
        WHILE EXISTS (SELECT 1 FROM public.tf_test_h7b_ctl WHERE source_id = NEW.source_id AND external_id = NEW.external_id AND hold) LOOP PERFORM pg_sleep(0.02); END LOOP;
        SELECT * INTO c FROM public.tf_test_h7b_ctl WHERE source_id = NEW.source_id AND external_id = NEW.external_id;
      END IF;
      IF c.fail_code IS NOT NULL THEN
        f := nextval(c.seq_name);
        IF f <= c.fail_first_n THEN RAISE EXCEPTION 'falha injetada no lote (teste H7)' USING ERRCODE = c.fail_code; END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h7b_ctl ON public.market_listings');
  await admin.query('CREATE TRIGGER tf_test_h7b_ctl BEFORE INSERT OR UPDATE ON public.market_listings FOR EACH ROW EXECUTE FUNCTION public.tf_test_h7b_ctl()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_h7b_ctl ON public.market_listings');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h7b_ctl()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_h7b_ctl');
  await admin.query(`DO $$ DECLARE s text; BEGIN FOR s IN SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' AND sequencename LIKE 'tf_test_h7b_seq_%' LOOP EXECUTE format('DROP SEQUENCE IF EXISTS public.%I', s); END LOOP; END $$`);
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_h7b_ctl'); });
afterEach(async () => {
  await admin.query('UPDATE public.tf_test_h7b_ctl SET hold = false').catch(() => {});
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const h of closers.splice(0).reverse()) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

/* ------------------------------------------------------------------------------------------------ fixtures */
let seq = 0;
async function sourceRow(runnable = true): Promise<{ id: string; code: string }> {
  const code = `s02h7q-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H7', 'partner_feed', $2, 'contrato sintético de teste', $3, $4) RETURNING id`,
    [code, runnable ? 'approved' : 'unverified', JSON.stringify({ store: runnable, display: true, aggregate: true, redistribute: false }), runnable])).rows[0].id;
  touched.push(id);
  return { id, code };
}
async function ownedJob(): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h7')
     RETURNING id, lease_token`)).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
async function jRun(h: UnitsHarness, src: string, job?: { jobId: string; token: string }) {
  const j = job ?? await ownedJob();
  const r = await runTx1(h.deps, j, { sourceId: src, uploadId: null });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { job: j, run: r.run };
}
const candidate = (externalId: string, over: Partial<CandidateListing> = {}): CandidateListing => ({ externalId, category: 'car', brand: 'Marca H7', model: `Modelo ${externalId}`,
  version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...over });
const item = (id: string, over: Partial<CandidateListing> = {}): Tx2Item => normalizeCandidate(candidate(id, over));
const req2 = (runId: string, src: string, items: Tx2Item[]) => ({ runId, sourceId: src, items, sourceAsOf: null });
const runRow = async (id: string) => (await admin.query('SELECT status, error_code, error_message, seen_count, created_count, updated_count FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];
const listingsOf = async (src: string) => (await admin.query('SELECT id, external_id, fingerprint, duplicate_group_id, price_cents, missed_runs FROM market_listings WHERE source_id = $1 ORDER BY external_id', [src])).rows;
const changesOf = async (src: string) => (await admin.query("SELECT c.type FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id WHERE l.source_id = $1 ORDER BY c.type, l.external_id", [src])).rows.map((r) => r.type as string);
const ctl = async (src: string, ext: string, o: { hold?: boolean; sleepS?: number; failCode?: string; failFirstN?: number }) => {
  const seqName = (await admin.query(`SELECT 'tf_test_h7b_seq_' || substr(md5($1), 1, 16) AS n`, [`${src}:${ext}`])).rows[0].n as string;
  await admin.query(`CREATE SEQUENCE IF NOT EXISTS public."${seqName}"`);
  await admin.query(`GRANT USAGE ON SEQUENCE public."${seqName}" TO PUBLIC`);
  await admin.query(`SELECT setval('public."${seqName}"', 1, false)`);
  await admin.query(`INSERT INTO public.tf_test_h7b_ctl (source_id, external_id, hold, sleep_s, fail_code, fail_first_n, seq_name) VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (source_id, external_id) DO UPDATE SET hold = EXCLUDED.hold, sleep_s = EXCLUDED.sleep_s, fail_code = EXCLUDED.fail_code, fail_first_n = EXCLUDED.fail_first_n, seq_name = EXCLUDED.seq_name`,
  [src, ext, o.hold ?? false, o.sleepS ?? 0, o.failCode ?? null, o.failFirstN ?? 0, `public."${seqName}"`]);
};
const releaseHold = (src: string) => admin.query('UPDATE public.tf_test_h7b_ctl SET hold = false WHERE source_id = $1', [src]);
const lockClient = async () => { const c = await adminClient('tf_test_lock'); extra.push(c); return c; };
/** Espera `n` sessões dos apps dados pausadas no gatilho (`PgSleep`). */
async function waitsPgSleep(apps: string[], n: number, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const c = (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = ANY($1::text[]) AND wait_event = 'PgSleep'", [apps])).rows[0].n;
    if (c >= n) return true;
    await sleep(20);
  }
  return false;
}
class Pages implements MarketSourceAdapter {
  constructor(public code: string, public pages: string[][]) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor === null ? 0 : Number(cursor);
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown): CandidateListing { return candidate(raw as string); }
}
const adapterFor = (code: string, a: MarketSourceAdapter) => { registerAdapter(code, () => a); adapters.push(code); };

/* ------------------------------------------------------------------------------------------------ TQ4(a) */
describe('TQ4 — política de novas tentativas (§3.4)', () => {
  it('(a) TX3: 55P03 e 40P01 somam no MESMO contador: 2 + 2 = 4 execuções e desiste (budget), sem escrever', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const src = (await sourceRow()).id;
    const { job, run } = await jRun(h, src);
    // falha 40P01 injetada no UPDATE da run (o CAS da TX3), nas primeiras 2 vezes em que ele acontecer
    await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_h7b_runctl (run_id uuid PRIMARY KEY, fail_first_n int NOT NULL)');
    await admin.query('GRANT SELECT ON public.tf_test_h7b_runctl TO PUBLIC');
    await admin.query('CREATE SEQUENCE IF NOT EXISTS public.tf_test_h7b_run_seq');
    await admin.query('GRANT USAGE ON SEQUENCE public.tf_test_h7b_run_seq TO PUBLIC');
    await admin.query(`SELECT setval('public.tf_test_h7b_run_seq', 1, false)`);
    // contagem por sequência (nextval não é transacional): contador em coluna seria desfeito pelo rollback da TX3
    await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_h7b_runctl() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE c record; f bigint;
      BEGIN
        SELECT * INTO c FROM public.tf_test_h7b_runctl WHERE run_id = OLD.id;
        IF FOUND THEN
          f := nextval('public.tf_test_h7b_run_seq');
          IF f <= c.fail_first_n THEN RAISE EXCEPTION 'deadlock injetado na TX3 (teste H7)' USING ERRCODE = '40P01'; END IF;
        END IF;
        RETURN NEW;
      END $$`);
    await admin.query('DROP TRIGGER IF EXISTS tf_test_h7b_runctl ON public.market_ingestion_runs');
    await admin.query('CREATE TRIGGER tf_test_h7b_runctl BEFORE UPDATE ON public.market_ingestion_runs FOR EACH ROW EXECUTE FUNCTION public.tf_test_h7b_runctl()');
    await admin.query('INSERT INTO public.tf_test_h7b_runctl (run_id, fail_first_n) VALUES ($1, 2)', [run.id]);
    try {
      const lk = await lockClient();
      const rec = installPgRecorder();
      try {
        const fences = () => rec.queries.filter((q) => q.client.applicationName === h.app && q.text === TX3_RUN_FENCE_J_SQL).length;
        await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
        const p = runTx3(h.deps, job, { runId: run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
          counters: { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 }, upload: null, absences: null, retry: null }, { random: () => 0.999 });
        p.catch(() => undefined);
        // execuções 1 e 2: 55P03 no fence (1), com a run travada; a pausa da 2ª (999 ms) é a janela para destravar
        await expect.poll(fences, { timeout: 10_000, interval: 10 }).toBe(2);
        await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [h.app])).rows[0].n, { timeout: 10_000, interval: 10 }).toBe(0);
        await lk.query('ROLLBACK');
        // execuções 3 e 4: 40P01 no CAS (gatilho); somando 2 + 2, o orçamento fecha em 4
        expect(await p).toMatchObject({ state: 'not_confirmed', executions: 4, detail: 'budget' });
        expect(fences()).toBe(4);
      } finally { rec.uninstall(); }
      expect(await runRow(run.id)).toMatchObject({ status: 'running', error_code: null }); // nada escrito
      expect(h.cap.named('job.tx3_not_confirmed').map((e) => e.fields)).toEqual([expect.objectContaining({ executions: 4, cause: 'budget' })]);
    } finally {
      await admin.query('DROP TRIGGER IF EXISTS tf_test_h7b_runctl ON public.market_ingestion_runs');
      await admin.query('DROP FUNCTION IF EXISTS public.tf_test_h7b_runctl()');
      await admin.query('DROP TABLE IF EXISTS public.tf_test_h7b_runctl');
      await admin.query('DROP SEQUENCE IF EXISTS public.tf_test_h7b_run_seq');
    }
  }, 60_000);

  it('(b) contador por unidade: dois lotes com 3 falhas cada confirmam; um lote com 4 falhas desiste e a TX-F fecha com error', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new Pages(s.code, [['P1'], ['P2']]));
    // 3 falhas 40P01 em cada lote (o gatilho conta por item), nenhuma a mais
    await ctl(s.id, 'P1', { failCode: '40P01', failFirstN: 3 });
    await ctl(s.id, 'P2', { failCode: '40P01', failFirstN: 3 });
    const job = await ownedJob();
    const port = createIngestPort(h.deps, job, { random: ZERO }).port;
    const r = await runSourceForJob(s.code, port);
    expect(r).toMatchObject({ status: 'succeeded', counters: { seen: 2, created: 2, updated: 0, priceChanges: 0, rejected: 0 } });
    expect((await listingsOf(s.id)).map((l) => l.external_id)).toEqual(['P1', 'P2']);
    expect(await changesOf(s.id)).toEqual(['first_seen', 'first_seen']); // cada lote contado uma vez só
    if ('runId' in r) expect(await runRow(r.runId)).toMatchObject({ status: 'succeeded', seen_count: 2, created_count: 2 });

    // um lote com 4 falhas: o orçamento da TX2 fecha e o módulo fecha a run pela TX-F com `error`
    const s2 = await sourceRow();
    adapterFor(s2.code, new Pages(s2.code, [['Q1']]));
    await ctl(s2.id, 'Q1', { failCode: '40P01', failFirstN: 4 });
    const job2 = await ownedJob();
    const port2 = createIngestPort(h.deps, job2, { random: ZERO }).port;
    await expect(runSourceForJob(s2.code, port2)).rejects.toMatchObject({ name: 'IngestUnitError', unit: 'tx2', outcome: 'budget' });
    const runs = (await admin.query('SELECT status, error_code FROM market_ingestion_runs WHERE job_id = $1', [job2.jobId])).rows;
    expect(runs).toEqual([{ status: 'failed', error_code: 'error' }]);
    expect(await listingsOf(s2.id)).toEqual([]);
  }, 60_000);

  it('(c) TX-F com o orçamento esgotado: gave_up sem escrever; run running, upload ready e linhas preservadas; regra (a) libera depois', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const adm: Session = await register('Admin H7 TQ4'); await makePlatformAdmin(adm.id);
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [['C1', 'car', 'Marca Feed', 'Modelo C1', '2021', '2022', '45000', '8990050', 'sim'].join(',')])).uploadId as string;
    const rows0 = Number((await admin.query('SELECT count(*) AS n FROM market_feed_rows WHERE upload_id = $1', [up])).rows[0].n);
    expect(rows0).toBeGreaterThan(0);
    const job = await ownedJob();
    const r1 = await runTx1(h.deps, job, { sourceId: f.id, uploadId: up });
    if (r1.kind !== 'created') throw new Error(r1.kind);
    const counters: RunCounters = { seen: 1, created: 0, updated: 0, priceChanges: 0, rejected: 0 };
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [r1.run.id]);
    expect(await runTxf(h.deps, job, { runId: r1.run.id, code: 'error', message: 'tx2: orçamento esgotado (teste H7)', counters }, { single: false, random: ZERO }))
      .toEqual({ kind: 'gave_up', detail: 'budget:55P03' });
    await lk.query('ROLLBACK');
    // nada escrito: a run segue running, o upload ready com as linhas brutas
    expect(await runRow(r1.run.id)).toMatchObject({ status: 'running', error_code: null });
    expect((await admin.query('SELECT status, run_id FROM market_feed_uploads WHERE id = $1', [up])).rows[0]).toEqual({ status: 'ready', run_id: r1.run.id });
    expect(Number((await admin.query('SELECT count(*) AS n FROM market_feed_rows WHERE upload_id = $1', [up])).rows[0].n)).toBe(rows0);
    // o job perde a posse (token trocado): a regra (a) da TX0 seguinte libera a run
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]);
    expect(await runTx0(h.deps, job, f.id)).toMatchObject({ kind: 'committed', leaseLost: 1 });
    expect(await runRow(r1.run.id)).toMatchObject({ status: 'failed', error_code: 'lease_lost' });
    expect((await admin.query('SELECT status FROM market_feed_uploads WHERE id = $1', [up])).rows[0].status).toBe('ready');
  }, 60_000);

  it('(d) o lote que desiste não toca a run nem o job de outro dono', async () => {
    const h = units(P({ lockTimeoutMs: 300 }));
    const srcA = (await sourceRow()).id; const srcB = (await sourceRow()).id;
    const a = await jRun(h, srcA); const b = await jRun(h, srcB);
    const lk = await lockClient();
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [a.run.id]);
    await expect(runTx2(h.deps, a.job, req2(a.run.id, srcA, [item('D1')]), { random: ZERO })).rejects.toMatchObject({ name: 'IngestUnitError', outcome: 'budget' });
    await lk.query('ROLLBACK');
    expect(await runRow(b.run.id)).toMatchObject({ status: 'running', error_code: null });
    expect((await admin.query('SELECT status, lease_token FROM jobs WHERE id = $1', [b.job.jobId])).rows[0]).toEqual({ status: 'running', lease_token: b.job.token });
    expect(await listingsOf(srcB)).toEqual([]);
    expect(await runRow(a.run.id)).toMatchObject({ status: 'running' }); // a própria também não foi fechada pela TX2
  }, 60_000);
});

/* ------------------------------------------------------------------------------------------------ TD1/TD2 */
/** Par de fontes com um anúncio cada, mesma external_id e impressões DIFERENTES (coleta D inicial).
 * As quilometragens são parâmetro porque a busca de duplicados é GLOBAL entre fontes: dois testes com as
 * mesmas impressões se agrupariam entre si (foi o que quebrou o TD2 quando o TD1 passou a criar o X2).
 * E a impressão usa FAIXAS de 5.000 km (normalize.ts): 40.000 e 41.000 caem na mesma faixa — os pares de
 * testes diferentes precisam de faixas diferentes, não só de valores diferentes. */
async function crossPair(mileageA = 40000, mileageB = 90000) {
  const a = await sourceRow(); const b = await sourceRow();
  // 1ª coleta (D): atributos diferentes por fonte → fingerprints diferentes, nenhum grupo
  const pa = new Pages(a.code, [['X1']]); const pb = new Pages(b.code, [['X1']]);
  pa.normalize = (raw) => candidate(raw as string, { mileage: mileageA });
  pb.normalize = (raw) => candidate(raw as string, { mileage: mileageB });
  adapterFor(a.code, pa); adapterFor(b.code, pb);
  await runSource(a.code); await runSource(b.code);
  const la = (await listingsOf(a.id))[0]; const lb = (await listingsOf(b.id))[0];
  expect(la.fingerprint).not.toBe(lb.fingerprint);
  expect(la.duplicate_group_id).toBeNull(); expect(lb.duplicate_group_id).toBeNull();
  return { a, b, la, lb };
}
describe('TD1 — deadlock entre fontes (assignGroup) com retry: dados, contadores e telemetria exatos', () => {
  it('duas coletas concorrentes: cada lote trava o próprio X1 e o assignGroup do X2 novo alcança o X1 da outra — 40P01, retry, tudo confirmado uma vez', async () => {
    const { a, b, la, lb } = await crossPair(20000, 120000);
    // Desenho do ciclo (SA §5.4): o lote de A atualiza o seu X1 (trava LA1) e insere X2 com a impressão de LB1
    // (assignGroup alcança LB1); o de B faz o simétrico (trava LB1, alcança LA1) → deadlock detectado (40P01).
    // (A primeira versão tentava cruzar pela MUDANÇA de impressão dos dois X1: o assignGroup só enxerga a
    // impressão nova da outra fonte depois do COMMIT dela, então o ciclo nunca se formava — as duas confirmavam
    // em 1 execução. O X2 novo com a impressão JÁ COMMITADA da outra fonte é o que forma o ciclo.)
    const pa = new Pages(a.code, [['X1', 'X2']]); const pb = new Pages(b.code, [['X1', 'X2']]);
    pa.normalize = (raw) => raw === 'X1' ? candidate('X1', { mileage: 20000, priceCents: 6_000_000 }) : candidate('X2', { model: 'Modelo X1', mileage: 120000, priceCents: 6_000_000 });
    pb.normalize = (raw) => raw === 'X1' ? candidate('X1', { mileage: 120000, priceCents: 6_000_000 }) : candidate('X2', { model: 'Modelo X1', mileage: 20000, priceCents: 6_000_000 });
    adapterFor(a.code, pa); adapterFor(b.code, pb);
    // sincroniza os dois lotes DENTRO do INSERT do X2 (o X1 próprio já está travado pelo UPDATE anterior do lote)
    await ctl(a.id, 'X2', { hold: true }); await ctl(b.id, 'X2', { hold: true });
    const hA = units(); const hB = units();
    const jobA = await ownedJob(); const jobB = await ownedJob();
    const rec = installPgRecorder();
    try {
      const pA = runSourceForJob(a.code, createIngestPort(hA.deps, jobA, { random: ZERO }).port);
      const pB = runSourceForJob(b.code, createIngestPort(hB.deps, jobB, { random: ZERO }).port);
      expect(await waitsPgSleep([hA.app, hB.app], 2)).toBe(true);
      await releaseHold(a.id); await releaseHold(b.id);
      const [rA, rB] = await Promise.all([pA, pB]);
      expect(rA).toMatchObject({ status: 'succeeded', counters: { seen: 2, created: 1, updated: 1, priceChanges: 1, rejected: 0 } });
      expect(rB).toMatchObject({ status: 'succeeded', counters: { seen: 2, created: 1, updated: 1, priceChanges: 1, rejected: 0 } });
      // evidência do retry: as duas TX2 somam ≥ 3 execuções (a vítima do 40P01 refez o lote)
      const fences = rec.queries.filter((q) => q.text === TX2_RUN_FENCE_J_SQL && (q.client.applicationName === hA.app || q.client.applicationName === hB.app));
      expect(fences.length).toBeGreaterThanOrEqual(3);
    } finally { rec.uninstall(); }
    // dados exatos, sem contagem dupla: por impressão, UM grupo — {LA2, LB1} na impressão de B, {LB2, LA1} na de A
    const laAll = await listingsOf(a.id); const lbAll = await listingsOf(b.id);
    const la1 = laAll.find((l) => l.external_id === 'X1')!; const la2 = laAll.find((l) => l.external_id === 'X2')!;
    const lb1 = lbAll.find((l) => l.external_id === 'X1')!; const lb2 = lbAll.find((l) => l.external_id === 'X2')!;
    expect(la1.id).toBe(la.id); expect(lb1.id).toBe(lb.id);
    expect(la2.fingerprint).toBe(lb1.fingerprint); expect(lb2.fingerprint).toBe(la1.fingerprint);
    expect(la2.duplicate_group_id).not.toBeNull(); expect(la2.duplicate_group_id).toBe(lb1.duplicate_group_id);
    expect(lb2.duplicate_group_id).not.toBeNull(); expect(lb2.duplicate_group_id).toBe(la1.duplicate_group_id);
    expect(la2.duplicate_group_id).not.toBe(lb2.duplicate_group_id);
    expect([la1.price_cents, lb1.price_cents]).toEqual([6_000_000, 6_000_000]);
    expect(await changesOf(a.id)).toEqual(['first_seen', 'first_seen', 'price']);
    expect(await changesOf(b.id)).toEqual(['first_seen', 'first_seen', 'price']);
    // telemetria (RunProbe → market_run_metrics) exata nas duas runs da 2ª coleta
    for (const job of [jobA, jobB]) {
      const run = (await admin.query('SELECT id FROM market_ingestion_runs WHERE job_id = $1', [job.jobId])).rows[0];
      expect(await runRow(run.id)).toMatchObject({ status: 'succeeded', seen_count: 2, created_count: 1, updated_count: 1 });
      expect((await admin.query('SELECT observed_before, matched, created FROM market_run_metrics WHERE run_id = $1', [run.id])).rows)
        .toEqual([{ observed_before: 1, matched: 1, created: 1 }]);
    }
  }, 60_000);
});

describe('TD2 — pares da matriz que compartilham L sem ciclo: nenhum deadlock, uma execução por unidade', () => {
  for (const dir of ['tx2A×tx3B', 'tx3A×tx2B'] as const) {
    it(`${dir}: com o grupo cruzado aberto ao mesmo tempo, os dois confirmam sem nova tentativa e o grupo fica consistente`, async () => {
      const { a, b } = await crossPair();
      const hA = units(); const hB = units();
      const ja = await jRun(hA, a.id); const jb = await jRun(hB, b.id);
      // o lote de uma fonte muda a impressão (assignGroup cruza para o anúncio da outra); a TX3 da outra tem ausências sobre os seus.
      // O anúncio do lado da TX3 já nasce com a impressão nova (SQL de teste): é ele que o assignGroup do lote encontra.
      const fpNew = item('X1', { mileage: 50000, priceCents: 6_000_000 }).fingerprint;
      await admin.query('UPDATE market_listings SET fingerprint = $1 WHERE source_id = $2', [fpNew, dir === 'tx2A×tx3B' ? b.id : a.id]);
      await admin.query("UPDATE market_listings SET last_seen_at = last_seen_at - interval '1 minute' WHERE source_id = ANY($1::uuid[])", [[a.id, b.id]]);
      const itA = item('X1', { mileage: 50000, priceCents: 6_000_000 });
      const itB = item('X1', { mileage: 50000, priceCents: 6_000_000 });
      await ctl(a.id, 'X1', { hold: true }); await ctl(b.id, 'X1', { hold: true });
      const rec = installPgRecorder();
      try {
        const tx2 = (h: UnitsHarness, job: { jobId: string; token: string }, runId: string, src: string, it: Tx2Item) => runTx2(h.deps, job, req2(runId, src, [it]), { random: ZERO });
        const tx3 = (h: UnitsHarness, job: { jobId: string; token: string }, run: { id: string; started_at: Date }, src: string) =>
          runTx3(h.deps, job, { runId: run.id, status: 'succeeded', complete: true, errorCode: null, errorMessage: null,
            counters: { seen: 1, created: 0, updated: 1, priceChanges: 1, rejected: 0 }, upload: null,
            absences: { sourceId: src, startedAt: run.started_at, threshold: 5 }, retry: null });
        const p1 = dir === 'tx2A×tx3B' ? tx2(hA, ja.job, ja.run.id, a.id, itA) : tx3(hA, ja.job, ja.run, a.id);
        const p2 = dir === 'tx2A×tx3B' ? tx3(hB, jb.job, jb.run, b.id) : tx2(hB, jb.job, jb.run.id, b.id, itB);
        expect(await waitsPgSleep([hA.app, hB.app], 1)).toBe(true); // pelo menos um lado dentro do lote/ausências
        await releaseHold(a.id); await releaseHold(b.id);
        const [r1, r2] = await Promise.all([p1, p2]);
        if (dir === 'tx2A×tx3B') { expect(r1).toMatchObject({ created: 0, updated: 1 }); expect(r2).toMatchObject({ state: 'confirmed' }); }
        else { expect(r1).toMatchObject({ state: 'confirmed' }); expect(r2).toMatchObject({ created: 0, updated: 1 }); }
        // nenhum deadlock: exatamente uma execução de cada unidade (nenhum fence repetido)
        const f2 = rec.queries.filter((q) => q.text === TX2_RUN_FENCE_J_SQL && (q.client.applicationName === hA.app || q.client.applicationName === hB.app));
        const f3 = rec.queries.filter((q) => q.text === TX3_RUN_FENCE_J_SQL && (q.client.applicationName === hA.app || q.client.applicationName === hB.app));
        expect(f2).toHaveLength(1); expect(f3).toHaveLength(1);
      } finally { rec.uninstall(); }
      const la2 = (await listingsOf(a.id))[0]; const lb2 = (await listingsOf(b.id))[0];
      // o lado do lote atribuiu o grupo; o lado da TX3 confirmou a run; nenhum anúncio duplicado nem perdido
      expect([la2.duplicate_group_id, lb2.duplicate_group_id].filter((g) => g !== null)).toHaveLength(2);
      expect(la2.duplicate_group_id).toBe(lb2.duplicate_group_id);
      expect(await runRow(ja.run.id)).toMatchObject({ status: dir === 'tx2A×tx3B' ? 'running' : 'succeeded' });
      expect(await runRow(jb.run.id)).toMatchObject({ status: dir === 'tx2A×tx3B' ? 'succeeded' : 'running' });
    }, 60_000);
  }
});
