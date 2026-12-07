/**
 * S0.2 PR 4, H4 — TJD1: separação dos caminhos J e D (TEST_STRATEGY, linha "TJD1, S5"; SYSTEM_ARCHITECTURE §1, D-4).
 *
 * **No processo real do worker** (`src/worker.ts`, filho, banco descartável), com espiões carregados por `--import`
 * (`tests/support/tjd1-preload.mjs`): um espião de módulos (carga de `ingestion.direct.ts` × `ingestion.service.ts`) e um
 * espião de instruções (`pg.Client.prototype.query`: texto, parâmetros, `application_name` e as linhas do claim). Jobs
 * `market.ingest` de fonte não arquivo (fonte interna) e de feed de arquivo → comprovado:
 * 1. o worker entrega o porto J ao handler (o handler exige `ctx.ingest`; as unidades J executam);
 * 2. o handler usa J: TX0 (só não arquivo), TX1, TX2 e TX3 pelas conexões do protocolo (`tfp1:`), com os fences do caminho J;
 * 3. o `jobId` dos fences é o do job reivindicado;
 * 4. o token dos fences é o devolvido pelo claim, o mesmo dos batimentos confirmados (posse válida) e o gravado na run;
 *    o token nunca chega ao handler (só existe dentro do porto);
 * 5. o caminho D não é carregado nem invocado pelo worker (nenhuma instrução D, nenhum corpo fora do protocolo);
 * 7. falha do J (409 na TX1 do feed de arquivo) → o job falha, sem cair no caminho D.
 * Controle positivo: os mesmos detectores disparam num processo que usa de fato o caminho D (`tjd1-d-control.ts`).
 *
 * **No processo de teste** (espiões do vitest sobre os módulos J e D): 6. sem porto J → falha explícita, nenhuma chamada
 * J nem D, nada lido do banco; 7. porto J que falha → o erro do J propaga, sem chamada D.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IngestUnitError, type JobIngestPort } from '../src/shared/ingest-port.js';
import { INSERT_RUN_SQL, JOB_FENCE_TOKEN_SQL, JOB_FENCE_DEADLINE_SQL, LOCK_SOURCE_SQL } from '../src/worker/bodies/run-claim.js';
import { TX2_JOB_FENCE_SQL, TX2_LEASE_DEADLINE_SQL, TX2_RUN_FENCE_D_SQL, TX2_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-batch.js';
import { TX3_JOB_FENCE_SQL, TX3_RUN_CAS_D_SQL, TX3_RUN_CAS_J_SQL, TX3_RUN_FENCE_D_SQL, TX3_RUN_FENCE_J_SQL } from '../src/worker/bodies/run-finalize.js';
import { ORPHAN_RUNS_SELECT_SOURCE_SQL } from '../src/worker/bodies/run-orphans.js';
import { TXF_RUN_CAS_D_SQL, TXF_RUN_CAS_J_SQL } from '../src/worker/bodies/run-close.js';
import { HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL } from '../src/worker/protocol/units/sql.js';
import { adminClient } from './support/s02-db.js';
import { apiDir, createWorkerDb, dbUrl, spawnWorker, withDb, type WorkerChild } from './support/worker-process.js';

vi.setConfig({ hookTimeout: 120_000 });

/* ------------------------------------------------------------- espiões do processo de teste (itens 6 e 7) */
const spy = vi.hoisted(() => ({ dLoaded: false, d: [] as string[], j: [] as string[] }));
vi.mock('../src/modules/market-radar/ingestion.direct.js', async (orig) => {
  spy.dLoaded = true;
  const m = await orig<Record<string, unknown>>();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) out[k] = typeof v === 'function' ? (...a: unknown[]) => { spy.d.push(k); return (v as (...x: unknown[]) => unknown)(...a); } : v;
  return out;
});
vi.mock('../src/modules/market-radar/ingestion.service.js', async (orig) => {
  const m = await orig<typeof import('../src/modules/market-radar/ingestion.service.js')>();
  return { ...m, runSourceForJob: (...a: Parameters<typeof m.runSourceForJob>) => { spy.j.push('runSourceForJob'); return m.runSourceForJob(...a); } };
});
vi.mock('../src/modules/market-radar/partner-feed.service.js', async (orig) => {
  const m = await orig<typeof import('../src/modules/market-radar/partner-feed.service.js')>();
  return { ...m, ingestPartnerFeedForJob: (...a: Parameters<typeof m.ingestPartnerFeedForJob>) => { spy.j.push('ingestPartnerFeedForJob'); return m.ingestPartnerFeedForJob(...a); } };
});

/* ------------------------------------------------------------------------------------- análise do registro */
interface Rec { kind: 'query' | 'module'; app?: string; pid?: number; text?: string; values?: unknown[] | null; rowCount?: number | null; rows?: { id: string; lease_token: string }[]; error?: string; url?: string }
const readLog = (f: string): Rec[] => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Rec) : []);
const isProto = (r: Rec) => typeof r.app === 'string' && r.app.startsWith('tfp1:');
const q = (log: Rec[], text: string) => log.filter((r) => r.kind === 'query' && r.text === text);
/** SQL exclusivo do caminho D (fences e CAS com `job_id IS NULL`). */
const D_ONLY = [TX2_RUN_FENCE_D_SQL, TX3_RUN_FENCE_D_SQL, TX3_RUN_CAS_D_SQL, TXF_RUN_CAS_D_SQL]; // H5: TX-F D
/** Corpos das unidades de dados (TX0–TX3): no worker, só podem executar em conexões do protocolo. */
const BODY_SQL = [LOCK_SOURCE_SQL, ORPHAN_RUNS_SELECT_SOURCE_SQL, INSERT_RUN_SQL, TX2_RUN_FENCE_J_SQL, TX2_RUN_FENCE_D_SQL, TX3_RUN_FENCE_J_SQL, TX3_RUN_FENCE_D_SQL, TX3_RUN_CAS_J_SQL, TX3_RUN_CAS_D_SQL,
  TXF_RUN_CAS_J_SQL, TXF_RUN_CAS_D_SQL];
/** Violações do caminho D num registro: módulo D carregado, SQL exclusivo do D, corpo fora do protocolo, run sem job. */
function dViolations(log: Rec[]): string[] {
  const v: string[] = [];
  for (const r of log) {
    if (r.kind === 'module' && /ingestion\.direct\./.test(r.url ?? '')) v.push(`módulo D carregado: ${r.url}`);
    if (r.kind !== 'query') continue;
    if (D_ONLY.includes(r.text!)) v.push(`SQL do caminho D: ${r.text!.slice(0, 60)}`);
    if (BODY_SQL.includes(r.text!) && !isProto(r)) v.push(`corpo fora do protocolo (${r.app}): ${r.text!.slice(0, 60)}`);
    if (r.text === INSERT_RUN_SQL && (r.values?.[3] == null || r.values?.[4] == null)) v.push('run criada sem job_id/token');
  }
  return v;
}

/* ------------------------------------------------------------------------------------------- processo real */
const DB = 'tratofeito_s02_tjd1_test';
const PRELOAD = ['--import', './tests/support/tjd1-preload.mjs'];
let admin: pg.Client;
let tmp: string;
const children: WorkerChild[] = [];

beforeAll(async () => {
  admin = await adminClient();
  await createWorkerDb(admin, DB);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tjd1-'));
}, 180_000);
afterAll(async () => {
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.end();
  fs.rmSync(tmp, { recursive: true, force: true });
}, 60_000);

async function seedFileFeed(c: pg.Client, code: string, ids: string[]): Promise<{ sourceId: string; uploadId: string }> {
  const user = (await c.query("INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'TJD1') RETURNING id", [`${code}@tjd1.test`])).rows[0].id;
  const sourceId = (await c.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'TJD1', 'partner_feed', 'approved', 'contrato sintético de teste', '{"store":true,"display":true,"aggregate":true,"redistribute":false}', true) RETURNING id`, [code])).rows[0].id;
  const uploadId = (await c.query(
    `INSERT INTO market_feed_uploads (source_id, uploaded_by, filename, sha256, size_bytes, rows_total, rows_staged, rows_skipped)
     VALUES ($1, $2, 'estoque.csv', md5(random()::text), 10, $3, $3, 0) RETURNING id`, [sourceId, user, ids.length])).rows[0].id;
  for (const [i, id] of ids.entries()) {
    await c.query('INSERT INTO market_feed_rows (upload_id, row_no, data) VALUES ($1, $2, $3)', [uploadId, i + 1, JSON.stringify({
      externalId: id, category: 'car', brand: 'Marca TJD1', model: `Modelo ${id}`, manufactureYear: '2021', modelYear: '2022', mileage: '45000',
      price: '8990050', available: 'sim', sellerType: 'dealer', priceUnit: 'cents' })]);
  }
  return { sourceId, uploadId };
}
const enqueueIngest = (c: pg.Client, code: string) =>
  c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('market.ingest', $1, clock_timestamp()) RETURNING id", [JSON.stringify({ source: code })]).then((r) => r.rows[0].id as string);

describe('TJD1 — processo real do worker: o handler market.ingest usa só o caminho J', () => {
  it('fonte não arquivo e feed de arquivo pelo porto J (jobId e token da posse válida); D nunca carregado nem invocado; J que falha não cai no D', async () => {
    const log = path.join(tmp, 'worker.jsonl');
    const feed = await withDb(DB, (c) => seedFileFeed(c, 'tjd1-feed', ['A1', 'A2', 'A3']));
    // feed de arquivo com run D `running` recente (job_id nulo, regra (b) só após 60 min): a TX1 do J recebe 409
    const busy = await withDb(DB, async (c) => {
      const s = await seedFileFeed(c, 'tjd1-busy', ['B1']);
      await c.query('INSERT INTO market_ingestion_runs (source_id) VALUES ($1)', [s.sourceId]);
      return s;
    });
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), TJD1_LOG: log }, 'src/worker.ts', PRELOAD);
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.boot', 90_000);
    const jobs = await withDb(DB, async (c) => ({
      internal: await enqueueIngest(c, 'tratofeito'),
      file: await enqueueIngest(c, 'tjd1-feed'),
      busy: await enqueueIngest(c, 'tjd1-busy'),
    }));
    const status = (id: string) => withDb(DB, async (c) => (await c.query('SELECT status, attempts, last_error FROM jobs WHERE id = $1', [id])).rows[0]);
    await expect.poll(async () => (await status(jobs.internal)).status, { timeout: 60_000, interval: 250 }).toBe('succeeded');
    await expect.poll(async () => (await status(jobs.file)).status, { timeout: 60_000, interval: 250 }).toBe('succeeded');
    await expect.poll(async () => (await status(jobs.busy)).attempts, { timeout: 60_000, interval: 250 }).toBeGreaterThanOrEqual(1);
    await expect.poll(async () => (await status(jobs.busy)).status, { timeout: 60_000, interval: 250 }).not.toBe('running');
    w.child.kill('SIGTERM');
    await w.exited;
    const rec = readLog(log);

    // espiões ativos neste processo: o gancho viu o módulo J e o espião de instruções viu o claim
    expect(rec.some((r) => r.kind === 'module' && /ingestion\.service\./.test(r.url ?? ''))).toBe(true);
    expect(new Set(rec.filter((r) => r.kind === 'query').map((r) => r.pid)).size).toBe(1);

    const runs = await withDb(DB, async (c) => (await c.query('SELECT id, job_id, job_lease_token, status, source_id FROM market_ingestion_runs WHERE job_id IS NOT NULL ORDER BY started_at')).rows);
    for (const [name, jobId] of [['internal', jobs.internal], ['file', jobs.file]] as const) {
      // 3/4: o claim devolveu (jobId, token); é a posse deste job
      const claims = rec.filter((r) => r.rows?.some((x) => x.id === jobId));
      expect(claims, name).toHaveLength(1);
      const token = claims[0].rows!.find((x) => x.id === jobId)!.lease_token;
      expect(token, name).toMatch(/^[0-9a-f-]{36}$/);
      // batimentos confirmados com esse token (posse válida durante a coleta)
      const beats = [...q(rec, HEARTBEAT_INITIAL_SQL), ...q(rec, HEARTBEAT_REGULAR_SQL)].filter((r) => r.values?.includes(jobId));
      expect(beats.length, name).toBeGreaterThanOrEqual(1);
      for (const b of beats.filter((x) => x.rowCount !== undefined)) { expect(b.values, name).toContain(token); expect(b.rowCount, name).toBe(1); }
      // 2: TX1, TX2 e TX3 do caminho J, pelas conexões do protocolo, com (jobId, token)
      const run = runs.find((r) => r.job_id === jobId)!;
      expect(run, name).toMatchObject({ job_id: jobId, job_lease_token: token, status: 'succeeded' });
      const expectJ = (text: string, values: unknown[]) => {
        const hits = q(rec, text).filter((r) => JSON.stringify(r.values) === JSON.stringify(values));
        expect(hits.length, `${name}: ${text.slice(0, 50)}`).toBeGreaterThanOrEqual(1);
        for (const h of hits) { expect(isProto(h), name).toBe(true); expect(h.rowCount, name).toBe(1); }
      };
      expectJ(JOB_FENCE_TOKEN_SQL, [jobId, token]);
      expectJ(JOB_FENCE_DEADLINE_SQL, [jobId]);
      expectJ(TX2_RUN_FENCE_J_SQL, [run.id, jobId, token]);
      expectJ(TX2_JOB_FENCE_SQL, [jobId, token]);
      expectJ(TX2_LEASE_DEADLINE_SQL, [jobId]);
      expectJ(TX3_RUN_FENCE_J_SQL, [run.id, jobId, token]);
      expectJ(TX3_JOB_FENCE_SQL, [jobId, token]);
      // nenhum fence de dados deste job com outro token
      for (const r of rec.filter((x) => x.kind === 'query' && [JOB_FENCE_TOKEN_SQL, TX2_JOB_FENCE_SQL, TX3_JOB_FENCE_SQL].includes(x.text!) && x.values?.[0] === jobId)) expect(r.values![1], name).toBe(token);
    }
    // o lote do feed de arquivo foi gravado pela TX2 do J (3 anúncios) e o upload fechado pela TX3
    expect(await withDb(DB, async (c) => (await c.query('SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1', [feed.sourceId])).rows[0].n)).toBe(3);
    expect(await withDb(DB, async (c) => (await c.query('SELECT status FROM market_feed_uploads WHERE id = $1', [feed.uploadId])).rows[0].status)).toBe('ingested');

    // 7: o J falhou (409 na TX1) e não houve fallback para o D: o job segue a política de falha; nada coletado
    const b = await status(jobs.busy);
    expect(b.last_error).toMatch(/coleta em andamento/);
    expect(await withDb(DB, async (c) => (await c.query('SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1', [busy.sourceId])).rows[0].n)).toBe(0);
    expect(q(rec, LOCK_SOURCE_SQL).filter((r) => r.values?.[0] === busy.sourceId && isProto(r)).length).toBeGreaterThanOrEqual(1);

    // 5: D nunca carregado nem invocado no processo do worker
    expect(dViolations(rec)).toEqual([]);

    // controle positivo: um processo que usa o caminho D dispara os mesmos detectores
    const clog = path.join(tmp, 'control.jsonl');
    const ctl = spawn(process.execPath, ['--import', 'tsx', ...PRELOAD, 'tests/support/tjd1-d-control.ts'],
      { cwd: apiDir, env: { ...process.env, DATABASE_URL: dbUrl(DB), TJD1_LOG: clog, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; ctl.stdout.on('data', (d) => { out += d; });
    expect(await new Promise<number | null>((r) => ctl.on('close', r))).toBe(0);
    expect(out).toContain('"event":"tjd1.d_control"');
    const cv = dViolations(readLog(clog));
    expect(cv.some((m) => m.startsWith('módulo D carregado'))).toBe(true);
    expect(cv.some((m) => m.startsWith('SQL do caminho D'))).toBe(true);
    expect(cv.some((m) => m.startsWith('corpo fora do protocolo'))).toBe(true);
    expect(cv.some((m) => m === 'run criada sem job_id/token')).toBe(true);
  }, 300_000);
});

/* --------------------------------------------------------------------------------------- processo de teste */
describe('TJD1 — handler market.ingest com espiões nos pontos J e D (processo de teste)', () => {
  const handlerOf = async () => {
    const { registerMarketHandlers } = await import('../src/modules/market-radar/jobs.js');
    const { handlerFor } = await import('../src/shared/jobs.js');
    registerMarketHandlers();
    return handlerFor('market.ingest')!;
  };
  it('6: sem porto J → falha explícita; nenhuma chamada J nem D; módulo D não carregado', async () => {
    spy.j.length = 0; spy.d.length = 0;
    const h = await handlerOf();
    const ac = new AbortController();
    await expect(h({ source: 'tratofeito' }, { jobId: 'x', attempt: 1, signal: ac.signal } as never)).rejects.toThrow('market.ingest exige o contexto do job (caminho J)');
    expect(spy.j).toEqual([]);
    expect(spy.d).toEqual([]);
    expect(spy.dLoaded).toBe(false);
  });
  it('7: porto J que falha → o erro do J chega ao ciclo, sem chamada D (nenhum fallback)', async () => {
    spy.j.length = 0; spy.d.length = 0;
    const h = await handlerOf();
    const err = new IngestUnitError('tx1', 'unknown', 'commit_unknown');
    const calls: string[] = [];
    const port: JobIngestPort = {
      path: 'J', jobId: 'job-tjd1',
      tx0: async () => { calls.push('tx0'); return { kind: 'committed', locked: 0, leaseLost: 0, stale: 0 }; },
      tx1: async () => { calls.push('tx1'); throw err; },
      tx2: async () => { calls.push('tx2'); throw new Error('inesperado'); },
      tx3: async () => { calls.push('tx3'); throw new Error('inesperado'); },
      txf: async () => { calls.push('txf'); throw new Error('inesperado'); },
      runMetrics: async () => { calls.push('runMetrics'); return false; },
      ingestBlockedAudit: async () => { calls.push('ingestBlockedAudit'); throw new Error('inesperado'); },
      report: () => { calls.push('report'); },
    };
    await expect(h({ source: 'tratofeito' }, { jobId: 'job-tjd1', attempt: 1, signal: new AbortController().signal, ingest: port })).rejects.toBe(err);
    expect(calls).toEqual(['tx0', 'tx1']);
    expect(spy.j).toEqual(['runSourceForJob']);
    expect(spy.d).toEqual([]);
    expect(spy.dLoaded).toBe(false);
  });
});
