/**
 * S0.2 PR 4, H4 — TJW1 e TJW2 (TEST_STRATEGY; decisão D4-9: caracterizar antes, comprovar depois, sem alterar a TS).
 *
 * Os mesmos cenários rodam em dois modos, com o mesmo arquivo:
 * - `TJW_MODE=characterize`: contra o código **anterior ao fence dos lotes** (commit `d3b5c36`, numa cópia de trabalho
 *   separada), registra a janela: depois de perder a posse, o primeiro worker **continua gravando** (gatilho de registro).
 *   O resultado fica no relatório do H4; este modo não roda no CI.
 * - padrão (CI): contra o código com a TX2 cercada, os mesmos cenários como **testes positivos**: o worker antigo para de
 *   gravar no primeiro lote depois da perda (`LeaseLostError`, sem `fail()`), a run liberada não é sobrescrita, não há duas
 *   runs gravando ao mesmo tempo e o novo dono conclui sem interferência.
 *
 * Montagem (só APIs existentes nos dois commits): W1 e W2 são harnesses das unidades (pools `tfp1:` próprios); W1 reivindica,
 * faz o batimento inicial e coleta pelo porto J com o adaptador parado entre páginas (o "handler longo"); o heartbeat de W1
 * não renova mais (equivalente ao bloqueio pelo proxy) e o sinal de W1 não é abortado (zumbi que não percebeu a perda). O
 * lease vence além de TTL + G (por SQL), a recuperação devolve o job e W2 o reivindica. Escritas registradas por gatilho em
 * `market_listing_changes` (cada anúncio novo grava `first_seen` com o `run_id`).
 * - TJW1: W2 coleta até o fim; depois W1 retoma.
 * - TJW2: a run de W1 envelhecida por SQL além de 60 min; W1 retoma enquanto a run de W2 está ativa (W2 parado entre páginas).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runSourceForJob } from '../src/modules/market-radar/ingestion.service.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { createIngestPort } from '../src/worker/protocol/units/ingest.js';
import { RecoveryState, runRecovery } from '../src/worker/protocol/units/recovery.js';
import { runRevoke } from '../src/worker/protocol/units/revoke.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });
const MODE = process.env.TJW_MODE === 'characterize' ? 'characterize' : 'fenced';

let admin: pg.Client;
const closers: UnitsHarness[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const P = () => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5, heartbeatLockTimeoutMs: 500,
  heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, lockTimeoutMs: 1000, statementTimeoutMs: 10_000, idleInTxTimeoutMs: 15_000 });
const H = () => { const h = unitsHarness({ role: 'app', params: P() }); closers.push(h); return h; };

beforeAll(async () => {
  admin = await adminClient();
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_tjw_log (seq bigserial PRIMARY KEY, run_id uuid, external_id text, at timestamptz NOT NULL DEFAULT clock_timestamp())');
  await admin.query('GRANT SELECT, INSERT ON public.tf_test_tjw_log TO PUBLIC');
  await admin.query('GRANT USAGE ON SEQUENCE public.tf_test_tjw_log_seq_seq TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_tjw_log() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO public.tf_test_tjw_log (run_id, external_id) SELECT NEW.run_id, l.external_id FROM market_listings l WHERE l.id = NEW.listing_id;
      RETURN NULL;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_tjw_log ON public.market_listing_changes');
  await admin.query('CREATE TRIGGER tf_test_tjw_log AFTER INSERT ON public.market_listing_changes FOR EACH ROW EXECUTE FUNCTION public.tf_test_tjw_log()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_tjw_log ON public.market_listing_changes');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_tjw_log()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_tjw_log');
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
afterEach(async () => {
  for (const h of closers.splice(0)) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
});

/** Adaptador com páginas fixas; cada página pode esperar um portão liberado pelo teste. */
class Gated implements MarketSourceAdapter {
  readonly reached = new Map<number, () => void>();
  private readonly gates = new Map<number, Promise<void>>();
  private readonly open = new Map<number, () => void>();
  private readonly arrived = new Map<number, Promise<void>>();
  constructor(public code: string, private readonly pages: string[][], gated: number[]) {
    for (const g of gated) {
      this.gates.set(g, new Promise((r) => this.open.set(g, r)));
      this.arrived.set(g, new Promise((r) => this.reached.set(g, r)));
    }
  }
  release(i: number) { this.open.get(i)!(); }
  waitArrival(i: number) { return this.arrived.get(i)!; }
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor === null ? 0 : Number(cursor);
    if (this.gates.has(i)) { this.reached.get(i)!(); await this.gates.get(i); }
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown): CandidateListing {
    return { externalId: raw as string, category: 'car', brand: 'Marca TJW', model: `Modelo ${raw as string}`, version: 'Base', manufactureYear: 2020,
      modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000 };
  }
}

let seq = 0;
async function scenario(aged: boolean) {
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs'); // o claim pega o job mais antigo: nenhum resíduo de outra suíte
  const code = `s02tjw-${++seq}-${Date.now() % 1_000_000}`;
  const src = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 TJW', 'api_provider', 'approved', 'contrato sintético de teste', '{"store":true,"display":true,"aggregate":true,"redistribute":false}', true) RETURNING id`, [code])).rows[0].id as string;
  touched.push(src);
  // W1: 3 páginas, parado antes da 2ª; W2: 2 páginas, parado antes da 2ª só no TJW2
  const a1 = new Gated(code, [['W1a'], ['W1b'], ['W1c']], [1]);
  const a2 = new Gated(code, [['N1'], ['N2']], aged ? [1] : []);
  let calls = 0;
  registerAdapter(code, () => (++calls === 1 ? a1 : a2)); adapters.push(code);
  const w1 = H(); const w2 = H();
  const job = (await admin.query("INSERT INTO jobs (type, payload, run_at) VALUES ('market.ingest', $1, clock_timestamp() - interval '1 second') RETURNING id", [JSON.stringify({ source: code })])).rows[0].id as string;
  const c1 = await runClaim({ ...w1.deps, workerId: w1.workerId });
  if (c1.kind !== 'claimed' || c1.job.id !== job) throw new Error('claim W1');
  const t1 = { jobId: job, token: c1.job.lease_token as string };
  expect(await runHeartbeat(w1.deps, w1.hb, t1, 'initial')).toMatchObject({ kind: 'renewed' });
  const ac1 = new AbortController(); // nunca abortado: W1 é o zumbi que não percebeu a perda
  const p1 = runSourceForJob(code, createIngestPort(w1.deps, t1, { signal: ac1.signal }).port);
  const r1 = p1.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));
  await a1.waitArrival(1);
  const run1 = (await admin.query('SELECT id FROM market_ingestion_runs WHERE job_id = $1', [job])).rows[0].id as string;
  if (aged) await admin.query("UPDATE market_ingestion_runs SET started_at = started_at - interval '2 hours' WHERE id = $1", [run1]);

  // perda da posse: lease vencido além de TTL + G; a recuperação devolve o job; W2 reivindica
  await ageLease(admin, job, 60);
  expect(await runRecovery(w2.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: job }] });
  await admin.query('UPDATE jobs SET run_at = clock_timestamp() - interval \'1 second\' WHERE id = $1', [job]);
  const c2 = await runClaim({ ...w2.deps, workerId: w2.workerId });
  if (c2.kind !== 'claimed' || c2.job.id !== job) throw new Error('claim W2');
  const t2 = { jobId: job, token: c2.job.lease_token as string };
  expect(await runHeartbeat(w2.deps, w2.hb, t2, 'initial')).toMatchObject({ kind: 'renewed' });
  const lossAt = (await admin.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
  // revogação do primeiro: 0 linhas
  const revoke1 = await runRevoke(w1.deps, 'complete', t1);

  const p2 = runSourceForJob(code, createIngestPort(w2.deps, t2).port);
  const r2 = p2.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));
  if (aged) await a2.waitArrival(1); else await r2;
  const run2 = (await admin.query('SELECT id FROM market_ingestion_runs WHERE job_id = $1 AND id <> $2', [job, run1])).rows[0]?.id as string | undefined;
  const runningBeforeW1Resumes = (await admin.query("SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1 AND status = 'running'", [src])).rows[0].n as number;

  // W1 retoma (TJW1: depois do fim de W2; TJW2: com a run de W2 ativa)
  a1.release(1);
  const res1 = await r1;
  const w2WritesBefore = (await admin.query('SELECT count(*)::int AS n FROM public.tf_test_tjw_log WHERE run_id = $1', [run2 ?? null])).rows[0].n as number;
  if (aged) a2.release(1);
  const res2 = await r2;

  const log = (await admin.query('SELECT run_id, external_id, at FROM public.tf_test_tjw_log WHERE run_id = ANY($1::uuid[]) ORDER BY seq', [[run1, run2].filter(Boolean)])).rows;
  const w1After = log.filter((l) => l.run_id === run1 && l.at > lossAt).map((l) => l.external_id as string);
  const runs = (await admin.query('SELECT id, status, error_code, error_message, created_count FROM market_ingestion_runs WHERE source_id = $1 ORDER BY started_at', [src])).rows;
  const listings = (await admin.query('SELECT external_id FROM market_listings WHERE source_id = $1 ORDER BY external_id', [src])).rows.map((r) => r.external_id as string);
  const out = { mode: MODE, aged, revoke1, w1: res1.ok ? { ok: true, status: (res1.v as { status: string }).status } : { ok: false, error: res1.e.name, detail: res1.e.message },
    w2: res2.ok ? { ok: true, status: (res2.v as { status: string }).status } : { ok: false, error: res2.e.name, detail: res2.e.message },
    w1WritesAfterLoss: w1After, w2WritesBefore, runningBeforeW1Resumes, runs: runs.map((r) => ({ who: r.id === run1 ? 'W1' : r.id === run2 ? 'W2' : '?', status: r.status, error_code: r.error_code, created: r.created_count })), listings };
  process.stdout.write(`TJW ${aged ? 2 : 1} (${MODE}): ${JSON.stringify(out)}\n`);
  return { out, run1, run2, w1After, res1, res2, revoke1, runs, listings };
}

describe(`TJW1/TJW2 — janela do worker antigo depois da perda da posse (${MODE})`, () => {
  it('TJW1: o primeiro perde a posse entre páginas; o segundo coleta até o fim; o primeiro retoma', async () => {
    const s = await scenario(false);
    expect(s.revoke1).toMatchObject({ kind: 'fenced' }); // revogação do primeiro: 0 linhas
    if (MODE === 'characterize') {
      // janela (antes do fence): as escritas do primeiro continuam depois da perda
      expect(s.w1After.length).toBeGreaterThan(0);
      return;
    }
    expect(s.w1After).toEqual([]);
    expect(s.res1).toMatchObject({ ok: false, e: { name: 'LeaseLostError', fence: 'run' } });
    expect(s.res2).toMatchObject({ ok: true, v: { status: 'succeeded' } });
    expect(s.out.runs).toEqual([
      { who: 'W1', status: 'failed', error_code: 'lease_lost', created: 0 }, // liberada pela regra (a) e não sobrescrita pelo antigo
      { who: 'W2', status: 'succeeded', error_code: null, created: 2 },
    ]);
    expect(s.listings).toEqual(['N1', 'N2', 'W1a']);
  });

  it('TJW2: run do primeiro envelhecida além de 60 min; o primeiro retoma com a run do segundo ativa', async () => {
    const s = await scenario(true);
    expect(s.revoke1).toMatchObject({ kind: 'fenced' });
    if (MODE === 'characterize') {
      // janela: duas runs gravando ao mesmo tempo (a do primeiro, já liberada, e a do segundo, ativa)
      expect(s.w1After.length).toBeGreaterThan(0);
      expect(s.out.w2WritesBefore).toBeGreaterThan(0);
      return;
    }
    expect(s.out.runningBeforeW1Resumes).toBe(1); // só a run do segundo
    expect(s.w1After).toEqual([]); // nenhuma escrita do primeiro com a run do segundo ativa
    expect(s.res1).toMatchObject({ ok: false, e: { name: 'LeaseLostError', fence: 'run' } });
    expect(s.res2).toMatchObject({ ok: true, v: { status: 'succeeded' } });
    expect(s.out.runs.map((r) => [r.who, r.status, r.error_code])).toEqual([['W1', 'failed', 'lease_lost'], ['W2', 'succeeded', null]]);
    expect(s.listings).toEqual(['N1', 'N2', 'W1a']);
  });
});
