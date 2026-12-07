/**
 * S0.2 PR 4, H6 — as duas últimas unidades do inventário da SA §3.4 (`run_metrics` e `ingest_blocked_audit`):
 * corpos `run-metrics.ts` e `blocked-audit.ts`, unidades em `units/ingest.ts` e o núcleo da coleta
 * (`ingestion.service.ts`) chamando só pelo porto. Com elas, o inventário fecha em 20/20 e nenhuma escrita do
 * caminho J sai pelo `db/pool.ts`. Estado persistido conferido em todos os casos.
 *
 * - TY5 (as duas): abertura A e `SET LOCAL` LT, ST, IT e CC (D4-6) na instrução observada (métricas: o
 *   `SELECT … FOR KEY SHARE` do job, a instrução (2) da §3.3; auditoria: o `INSERT` em `audit_events`), canal
 *   `job_unit`, ordem fence → INSERT → COMMIT nas métricas.
 * - Métricas (§3.3): transação própria, fora da TX3; com posse grava (idempotente por `run_id`); sem posse
 *   (token trocado) nada grava e devolve `false`; o prazo do lease **não** é conferido (como na TX3); erro do
 *   banco → `false`, **nunca lança**.
 * - Auditoria (§3.4): uma execução; grava o registro de sempre; erro conhecido do corpo propaga (como a TX1).
 * - Módulo (caminho J): fonte bloqueada → registro pela unidade e `TermsNotApprovedError`, sem run; coleta
 *   confirmada → métricas gravadas pela unidade. Caminho D: os mesmos corpos, sem fence.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_PATH, runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { runSourceForJob } from '../src/modules/market-radar/ingestion.service.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import { TermsNotApprovedError, type CandidateListing, type MarketSourceAdapter, type Page } from '../src/modules/market-radar/sources/types.js';
import type { RunMetricsRequest } from '../src/shared/ingest-port.js';
import { AUDIT_EVENT_INSERT_SQL } from '../src/shared/audit-sql.js';
import { TXF_JOB_FENCE_SQL } from '../src/worker/bodies/run-close.js';
import { RUN_METRICS_INSERT_SQL } from '../src/worker/bodies/run-metrics.js';
import { createIngestPort, runIngestBlockedAudit, runRunMetrics, runTx1 } from '../src/worker/protocol/units/ingest.js';
import { smallParams } from './support/protocol-env.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { adminClient } from './support/s02-db.js';
import { installObserver, serverDefaults, unitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const adapters: string[] = [];
const touched: string[] = [];
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
const units = (params = P()) => { const h = unitsHarness({ role: 'app', params }); closers.push(h); return h; };

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => {
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs'); });
afterEach(async () => {
  for (const h of closers.splice(0).reverse()) await h.close();
  while (adapters.length) unregisterAdapter(adapters.pop()!);
});

let seq = 0;
async function sourceRow(over: { enabled?: boolean; terms?: string } = {}): Promise<{ id: string; code: string }> {
  const code = `s02h6-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H6', 'api_provider', $2, 'contrato sintético de teste', '{"store":true,"display":true,"aggregate":true,"redistribute":false}', $3) RETURNING id`,
    [code, over.terms ?? 'approved', over.enabled ?? true])).rows[0].id;
  touched.push(id);
  return { id, code };
}
async function ownedJob(): Promise<{ jobId: string; token: string }> {
  const r = (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
     VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h6')
     RETURNING id, lease_token`)).rows[0];
  return { jobId: r.id, token: r.lease_token };
}
async function jRun(h: ReturnType<typeof units>) {
  const job = await ownedJob();
  const s = await sourceRow();
  const r = await runTx1(h.deps, job, { sourceId: s.id, uploadId: null });
  if (r.kind !== 'created') throw new Error(r.kind);
  return { job, run: r.run, source: s };
}
const M = (runId: string, over: Partial<RunMetricsRequest> = {}): RunMetricsRequest => ({ runId, coverage: 'full', observedBefore: 10, matched: 4,
  reappeared: 1, created: 3, duplicates: 2, gapBuckets: JSON.stringify({ counts: Array(16).fill(0), negative: 0, invalid: 0 }),
  pages: 2, intervalSeconds: 3600, finishedCleanly: true, schemeVersion: 1, ...over });
const metricsRow = async (runId: string) => (await admin.query('SELECT coverage, observed_before, matched, created, finished_cleanly FROM market_run_metrics WHERE run_id = $1', [runId])).rows;
const auditRows = async (entityId: string) => (await admin.query("SELECT action, entity_type, data FROM audit_events WHERE action = 'market.ingest_blocked' AND entity_id = $1", [entityId])).rows;

/* ------------------------------------------------------------------------------------------------ TY5 */
describe('TY5 — run_metrics: abertura A e SET LOCAL LT/ST/IT/CC na instrução observada (fence (2) da §3.3); ordem fence → INSERT → COMMIT', () => {
  it('tfp1:, read committed, warning, LT/ST/IT/CC da unidade (≠ servidor); grava com a posse', async () => {
    const h = units(P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 }));
    const sd = await serverDefaults(admin);
    const { job, run } = await jRun(h);
    const obs = installObserver((x) => x === TXF_JOB_FENCE_SQL);
    try {
      expect(await runRunMetrics(h.deps, job, M(run.id))).toBe(true);
      expect(obs.records).toHaveLength(1);
      expect(obs.records[0]).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', lt: '600ms', st: '7s', it: '6s', cc: '2s' });
      for (const k of ['lt', 'st', 'it', 'cc'] as const) expect(obs.records[0][k], k).not.toBe(sd[k]);
    } finally { obs.uninstall(); }
    expect(await metricsRow(run.id)).toEqual([{ coverage: 'full', observed_before: 10, matched: 4, created: 3, finished_cleanly: true }]);
    const { job: j2, run: r2 } = await jRun(h);
    const rec = installPgRecorder();
    try {
      await runRunMetrics(h.deps, j2, M(r2.id));
      const mine = rec.queries.filter((q) => q.client.applicationName === h.app).map((q) => q.text);
      const i = mine.indexOf(TXF_JOB_FENCE_SQL);
      expect(mine.slice(i, i + 3)).toEqual([TXF_JOB_FENCE_SQL, RUN_METRICS_INSERT_SQL, 'COMMIT']);
    } finally { rec.uninstall(); }
  });
});

describe('TY5 — ingest_blocked_audit: abertura A e SET LOCAL LT/ST/IT/CC na instrução observada (o INSERT)', () => {
  it('tfp1:, read committed, warning, LT/ST/IT/CC da unidade (≠ servidor); grava o registro de sempre', async () => {
    const h = units(P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 }));
    const sd = await serverDefaults(admin);
    const job = await ownedJob();
    const s = await sourceRow({ enabled: false });
    const obs = installObserver((x) => x === AUDIT_EVENT_INSERT_SQL);
    try {
      await runIngestBlockedAudit(h.deps, job, { actorId: null, action: 'market.ingest_blocked', entityType: 'market_source', entityId: s.id, data: { code: s.code, terms: 'approved', enabled: false } });
      expect(obs.records).toHaveLength(1);
      expect(obs.records[0]).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', lt: '600ms', st: '7s', it: '6s', cc: '2s' });
      for (const k of ['lt', 'st', 'it', 'cc'] as const) expect(obs.records[0][k], k).not.toBe(sd[k]);
    } finally { obs.uninstall(); }
    expect(await auditRows(s.id)).toEqual([{ action: 'market.ingest_blocked', entity_type: 'market_source', data: { code: s.code, terms: 'approved', enabled: false } }]);
  });
});

/* --------------------------------------------------------------------------------------- métricas (§3.3) */
describe('run_metrics — posse, idempotência e nunca lança (§3.3)', () => {
  it('idempotente por run_id: a segunda gravação devolve false e a primeira vence', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    expect(await runRunMetrics(h.deps, job, M(run.id))).toBe(true);
    expect(await runRunMetrics(h.deps, job, M(run.id, { created: 99 }))).toBe(false);
    expect(await metricsRow(run.id)).toEqual([{ coverage: 'full', observed_before: 10, matched: 4, created: 3, finished_cleanly: true }]);
  });
  it('sem posse (token trocado): fence com 0 linhas → false, nada gravado, sem exceção', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]);
    expect(await runRunMetrics(h.deps, job, M(run.id))).toBe(false);
    expect(await metricsRow(run.id)).toEqual([]);
  });
  it('lease vencido com o token intacto: grava (o prazo do lease não é conferido, como na TX3)', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query("UPDATE jobs SET lease_expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1", [job.jobId]);
    expect(await runRunMetrics(h.deps, job, M(run.id))).toBe(true);
    expect(await metricsRow(run.id)).toHaveLength(1);
  });
  it('erro do banco (run inexistente, FK 23503): false, nunca lança', async () => {
    const h = units();
    const job = await ownedJob();
    await expect(runRunMetrics(h.deps, job, M(crypto.randomUUID()))).resolves.toBe(false);
  });
});

/* ------------------------------------------------------------------------------------- auditoria (§3.4) */
describe('ingest_blocked_audit — uma execução; erro conhecido do corpo propaga', () => {
  it('actor_id inválido (22P02 no INSERT): o erro original chega a quem chamou e nada fica gravado', async () => {
    const h = units();
    const job = await ownedJob();
    const s = await sourceRow({ enabled: false });
    await expect(runIngestBlockedAudit(h.deps, job, { actorId: 'nao-e-uuid', action: 'market.ingest_blocked', entityType: 'market_source', entityId: s.id, data: {} }))
      .rejects.toMatchObject({ code: '22P02' });
    expect(await auditRows(s.id)).toEqual([]);
  });
});

/* ----------------------------------------------------------------------------------- módulo (caminhos J e D) */
class Pages implements MarketSourceAdapter {
  constructor(public code: string, public pages: string[][]) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor === null ? 0 : Number(cursor);
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown): CandidateListing {
    return { externalId: raw as string, category: 'car', brand: 'Marca H6', model: `Modelo ${raw as string}`, version: 'Base', manufactureYear: 2020,
      modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000 };
  }
}
const adapterFor = (code: string, a: MarketSourceAdapter) => { registerAdapter(code, () => a); adapters.push(code); };

describe('módulo — caminho J pelas unidades; caminho D pelos mesmos corpos', () => {
  it('J: fonte bloqueada → auditoria gravada pela unidade, TermsNotApprovedError, nenhuma run', async () => {
    const h = units();
    const s = await sourceRow({ enabled: false });
    const job = await ownedJob();
    const port = createIngestPort(h.deps, job).port;
    await expect(runSourceForJob(s.code, port)).rejects.toBeInstanceOf(TermsNotApprovedError);
    expect(await auditRows(s.id)).toEqual([{ action: 'market.ingest_blocked', entity_type: 'market_source', data: { code: s.code, terms: 'approved', enabled: false } }]);
    expect((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1', [s.id])).rows[0].n).toBe(0);
  });
  it('J: coleta confirmada → métricas gravadas pela unidade run_metrics', async () => {
    const h = units();
    const s = await sourceRow();
    adapterFor(s.code, new Pages(s.code, [['L1']]));
    const job = await ownedJob();
    const port = createIngestPort(h.deps, job).port;
    const r = await runSourceForJob(s.code, port);
    if (r.status === 'already_confirmed') throw new Error(r.status);
    expect(r.status).toBe('succeeded');
    expect(await metricsRow(r.runId)).toEqual([{ coverage: 'full', observed_before: 0, matched: 0, created: 1, finished_cleanly: true }]);
  });
  it('D: fonte bloqueada → auditoria gravada pelo corpo, TermsNotApprovedError, nenhuma run', async () => {
    const s = await sourceRow({ terms: 'unverified' });
    await expect(runSource(s.code)).rejects.toBeInstanceOf(TermsNotApprovedError);
    expect(await auditRows(s.id)).toEqual([{ action: 'market.ingest_blocked', entity_type: 'market_source', data: { code: s.code, terms: 'unverified', enabled: true } }]);
    expect((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1', [s.id])).rows[0].n).toBe(0);
  });
  it('D: runMetrics sem job grava; ingestBlockedAudit grava o registro', async () => {
    const s = await sourceRow();
    const runId = (await admin.query("INSERT INTO market_ingestion_runs (source_id, status, started_at) VALUES ($1, 'succeeded', now()) RETURNING id", [s.id])).rows[0].id;
    expect(await DIRECT_PATH.runMetrics(M(runId))).toBe(true);
    expect(await metricsRow(runId)).toHaveLength(1);
    await DIRECT_PATH.ingestBlockedAudit({ actorId: null, action: 'market.ingest_blocked', entityType: 'market_source', entityId: s.id, data: { code: s.code, terms: 'approved', enabled: false } });
    expect(await auditRows(s.id)).toHaveLength(1);
  });
});
