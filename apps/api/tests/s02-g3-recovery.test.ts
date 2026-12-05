/**
 * S0.2 PR 3 (G3) — garantia G3 (SYSTEM_ARCHITECTURE §5, "Garantias"): com a manutenção em laço próprio e o intervalo
 * contado do início do ciclo, um job cujo worker morre é devolvido em até t0 + TTL + G + max(MI + MJ, D_max) + R
 * (155 + max(35, D_max) + R com os defaults; R = a unidade de recuperação até o COMMIT, ressalva formal; 185 s + R
 * quando D_max ≤ 35 s). Os testes conferem o limite TTL + G + MI + MJ com o banco respondendo (D e R de milissegundos). Dois workers reais
 * (`src/worker.ts`) num banco descartável; o que reivindicou o job leva SIGKILL com o handler em curso; mede-se do
 * SIGKILL até a recuperação efetiva pelo outro (o token do job deixa de ser o do morto: devolução pela recuperação e,
 * em seguida, novo claim).
 *
 * Como o lease foi renovado no máximo até o SIGKILL, `lease_expires_at ≤ kill + TTL`, e o limite medido desde o SIGKILL
 * é conservador. O handler (`jobs.cleanup`) fica preso numa linha travada pelo teste, para continuar em curso.
 *
 * - Parâmetros reduzidos (na suíte): TTL 30, G 5, MI 10, MJ 2 → limite 47 s.
 * - Defaults (TTL 120, G 30, MI 30, MJ 5 → 185 s): só com `S02_G3_DEFAULTS=1` (≈ 4 min; fora da CI recorrente).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, spawnWorker, withDb, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_g3_test';
let admin: pg.Client;
const children: WorkerChild[] = [];
const lockers: pg.Client[] = [];

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterEach(async () => {
  for (const l of lockers.splice(0)) await l.end().catch(() => undefined);
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  await withDb(DB, (c) => c.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs')).catch(() => undefined);
});
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

/** Todos os parâmetros explícitos (os de `CHILD_PARAMS` são sobrescritos). */
const DEFAULTS = {
  JOB_LEASE_SECONDS: '120', JOB_HEARTBEAT_SECONDS: '30', JOB_HEARTBEAT_LOCK_TIMEOUT_MS: '2000', JOB_HEARTBEAT_QUERY_TIMEOUT_MS: '10000',
  JOB_SELF_FENCE_SECONDS: '100', JOB_RECOVERY_GRACE_SECONDS: '30', WORKER_LOCK_TIMEOUT_MS: '5000', WORKER_STATEMENT_TIMEOUT_MS: '30000',
  WORKER_IDLE_IN_TX_TIMEOUT_MS: '30000', JOB_MAINTENANCE_INTERVAL_SECONDS: '30', JOB_MAINTENANCE_JITTER_SECONDS: '5', SHUTDOWN_GRACE_SECONDS: '40',
  BATCH_TX_MAX_SECONDS: '45', // PR 4 (H1, D4-3): default do BT (o de CHILD_PARAMS, 15, viola R-BT com ST 30000)
};
const REDUCED = { JOB_LEASE_SECONDS: '30', JOB_RECOVERY_GRACE_SECONDS: '5', JOB_MAINTENANCE_INTERVAL_SECONDS: '10', JOB_MAINTENANCE_JITTER_SECONDS: '2' };

interface Measure { boundS: number; fromKillMs: number; fromLeaseExpiryMs: number; recoveredBy: string }

async function measure(env: Record<string, string>, bootTimeoutMs: number): Promise<Measure> {
  const ttl = Number(env.JOB_LEASE_SECONDS); const g = Number(env.JOB_RECOVERY_GRACE_SECONDS);
  const mi = Number(env.JOB_MAINTENANCE_INTERVAL_SECONDS); const mj = Number(env.JOB_MAINTENANCE_JITTER_SECONDS);
  const ws = [spawnWorker({ DATABASE_URL: dbUrl(DB), ...env }), spawnWorker({ DATABASE_URL: dbUrl(DB), ...env })];
  children.push(...ws);
  const ids = await Promise.all(ws.map(async (w) => (await w.waitFor((l) => l.event === 'worker.boot', 60_000)).worker_id as string));
  // linha que o handler jobs.cleanup tenta apagar, travada pelo teste: o handler fica em curso (com o heartbeat ativo)
  const locker = new pg.Client({ connectionString: dbUrl(DB), application_name: 'tf_test_g3_lock' });
  await locker.connect(); lockers.push(locker);
  const old = (await locker.query("INSERT INTO jobs (type, status, finished_at) VALUES ('s02.g3_old', 'succeeded', now() - interval '30 days') RETURNING id")).rows[0].id;
  await locker.query('BEGIN');
  await locker.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [old]);
  const job = await withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('jobs.cleanup', '{}', now() - interval '1 second') RETURNING id")).rows[0].id as string);
  // o job é reivindicado por um dos dois e o handler fica preso no DELETE
  let owner = -1; let token = '';
  await expect.poll(async () => {
    const r = (await withDb(DB, (c) => c.query("SELECT locked_by, lease_token, claimed_at < locked_at AS started FROM jobs WHERE id = $1 AND status = 'running'", [job]))).rows[0];
    if (!r || !r.started) return false;
    owner = ids.findIndex((id) => String(r.locked_by).includes(id)); token = r.lease_token;
    return owner >= 0;
  }, { timeout: bootTimeoutMs, interval: 200 }).toBe(true);
  // pelo menos um batimento regular depois do inicial, para o SIGKILL acontecer no meio da posse
  await new Promise((r) => setTimeout(r, Number(env.JOB_HEARTBEAT_SECONDS ?? '5') * 1000 + 500));
  ws[owner].kill();
  await ws[owner].exited;
  const killedAt = Date.now();
  const leaseExpiry = (await withDb(DB, (c) => c.query('SELECT (extract(epoch FROM lease_expires_at) * 1000)::float8 AS e FROM jobs WHERE id = $1', [job]))).rows[0].e as number;
  let recoveredAt = 0;
  await expect.poll(async () => {
    const r = (await withDb(DB, (c) => c.query('SELECT lease_token, status FROM jobs WHERE id = $1', [job]))).rows[0];
    if (r.lease_token !== token) { recoveredAt ||= Date.now(); return true; }
    return false;
  }, { timeout: (ttl + g + mi + mj + 30) * 1000, interval: 100 }).toBe(true);
  const after = (await withDb(DB, (c) => c.query('SELECT status, locked_by, attempts FROM jobs WHERE id = $1', [job]))).rows[0];
  await locker.query('ROLLBACK');
  return { boundS: ttl + g + mi + mj, fromKillMs: recoveredAt - killedAt, fromLeaseExpiryMs: recoveredAt - leaseExpiry,
    recoveredBy: after.locked_by ? (String(after.locked_by).includes(ids[1 - owner]) ? 'reivindicado de novo pelo worker sobrevivente' : String(after.locked_by)) : `devolvido à fila pelo worker sobrevivente (${after.status}, attempts ${after.attempts})` };
}

describe('G3 — devolução em até TTL + G + MI + MJ depois da morte do worker', () => {
  it('parâmetros reduzidos (TTL 30, G 5, MI 10, MJ 2): recuperação pelo outro worker em até 47 s do SIGKILL, e depois do vencimento + G', async () => {
    const m = await measure(REDUCED, 120_000);
    process.stdout.write(`G3 reduzido: ${JSON.stringify(m)}\n`);
    expect(m.fromKillMs).toBeLessThanOrEqual(m.boundS * 1000);
    expect(m.fromLeaseExpiryMs).toBeGreaterThanOrEqual(Number(REDUCED.JOB_RECOVERY_GRACE_SECONDS) * 1000 - 1000); // não antes de TTL + G
  }, 240_000);

  it.skipIf(!process.env.S02_G3_DEFAULTS)('defaults (TTL 120, G 30, MI 30, MJ 5): recuperação pelo outro worker em até 185 s do SIGKILL', async () => {
    const m = await measure(DEFAULTS, 240_000);
    process.stdout.write(`G3 defaults: ${JSON.stringify(m)}\n`);
    expect(m.boundS).toBe(185);
    expect(m.fromKillMs).toBeLessThanOrEqual(185_000);
    expect(m.fromLeaseExpiryMs).toBeGreaterThanOrEqual(30_000 - 1000);
  }, 600_000);
});
