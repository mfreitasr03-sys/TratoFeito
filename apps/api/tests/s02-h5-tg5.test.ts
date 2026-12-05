/**
 * S0.2 PR 4, H5 — TG5 por processo (TEST_STRATEGY TG5; SYSTEM_ARCHITECTURE §9, passo 5 e prazo total; decisão D-H5-7):
 * worker real (`startWorkerProcess`, com um adaptador de teste) com o handler `market.ingest` preso fora de uma unidade depois do
 * 1º lote; a run travada por uma transação de teste (a TX-F não obtém o lock). No SIGTERM:
 * - SG vence; o ciclo fecha o porto e faz a TX-F `shutdown` com **uma** execução, que desiste (`55P03`) sem escrever;
 * - o job é liberado (`attempts − 1`); o `pool.end()` não termina (conexão presa) e o **timer T** encerra o processo com saída 1
 *   dentro de SG + LT + HBQ + LT, sem esperar a operação presa;
 * - depois, a run que ficou `running` é liberada pela regra (a) da §8 (manutenção de outro worker), com o upload intocado.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, spawnWorker, withDb, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_tg5_test';
const SG = '6'; // R-SG: SG ≥ ST/1000 + 5 (ST 0,4 s nos parâmetros do filho)
let admin: pg.Client;
const children: WorkerChild[] = [];
const lockers: pg.Client[] = [];

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterAll(async () => {
  for (const l of lockers.splice(0)) await l.end().catch(() => undefined);
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.end();
}, 60_000);

const ev = (w: WorkerChild, name: string) => w.lines.filter((l) => l.event === name);

describe('TG5 — TX-F bloqueada no encerramento: uma execução, timer T, saída segura e recuperação posterior', () => {
  it('SG vencido com o handler preso → TX-F shutdown (1 execução, 55P03) sem escrita; liberação; timer T → saída 1; regra (a) libera a run depois', async () => {
    const code = 'tg5-src';
    await withDb(DB, (c) => c.query(`INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
      VALUES ($1, 'TG5', 'api_provider', 'approved', 'contrato sintético de teste', '{"store":true,"display":true,"aggregate":true,"redistribute":false}', true)`, [code]));
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG, TG5_SOURCE: code }, 'tests/support/worker-tg5-entry.ts');
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.boot', 90_000);
    const job = await withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('market.ingest', $1, clock_timestamp()) RETURNING id", [JSON.stringify({ source: code })])).rows[0].id as string);
    // 1º lote confirmado e o handler preso na 2ª página
    await expect.poll(() => withDb(DB, async (c) => (await c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query = 'SELECT pg_sleep(30)' AND state = 'active'")).rows[0].n), { timeout: 60_000, interval: 200 }).toBe(1);
    const run = await withDb(DB, async (c) => (await c.query('SELECT id, status, created_count FROM market_ingestion_runs WHERE job_id = $1', [job])).rows[0]);
    expect(run.status).toBe('running');
    expect(await withDb(DB, async (c) => (await c.query('SELECT count(*)::int AS n FROM market_listings')).rows[0].n)).toBe(2);
    // a TX-F não obterá o lock da run
    const lk = new pg.Client({ connectionString: dbUrl(DB), application_name: 'tf_test_tg5_lock' });
    await lk.connect(); lockers.push(lk);
    await lk.query('BEGIN');
    await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [run.id]);
    const t0 = Date.now();
    w.child.kill('SIGTERM');
    const code1 = (await w.exited).code;
    const took = Date.now() - t0;
    // T = SG + LT + HBQ + LT = 6 + 0,2 + 1 + 0,2 = 7,4 s (CHILD_PARAMS)
    expect(code1).toBe(1);
    expect(ev(w, 'worker.shutdown_deadline').map((l) => l.deadline_ms)).toEqual([7400]);
    expect(took).toBeGreaterThanOrEqual(Number(SG) * 1000 - 200);
    expect(took).toBeLessThan(7400 + 3000);
    // TX-F do ciclo: uma execução, 55P03, nada escrito
    expect(ev(w, 'job.txf_not_confirmed').map((l) => [l.single, l.executions, l.cause])).toEqual([[true, 1, 'single:55P03']]);
    expect(ev(w, 'job.txf_by_cycle').map((l) => l.result)).toEqual(['gave_up']);
    expect(ev(w, 'job.txf_closed')).toEqual([]);
    expect(ev(w, 'job.shutdown_released').map((l) => l.reason)).toEqual(['grace_expired']);
    await lk.query('ROLLBACK');
    expect(await withDb(DB, async (c) => (await c.query('SELECT status, error_code FROM market_ingestion_runs WHERE id = $1', [run.id])).rows[0])).toEqual({ status: 'running', error_code: null });
    expect(await withDb(DB, async (c) => (await c.query('SELECT status, attempts, lease_token FROM jobs WHERE id = $1', [job])).rows[0])).toEqual({ status: 'queued', attempts: 0, lease_token: null });
    // recuperação posterior: a manutenção de outro worker libera a run pela regra (a) (o job já não tem aquele token)
    const w2 = spawnWorker({ DATABASE_URL: dbUrl(DB) });
    children.push(w2);
    await w2.waitFor((l) => l.event === 'worker.boot', 90_000);
    await expect.poll(() => withDb(DB, async (c) => (await c.query('SELECT status, error_code FROM market_ingestion_runs WHERE id = $1', [run.id])).rows[0]), { timeout: 60_000, interval: 500 })
      .toEqual({ status: 'failed', error_code: 'lease_lost' });
    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 240_000);
});
