/**
 * S0.2 PR 3 (G4) — SIGTERM por processo (`src/worker.ts` real, banco descartável):
 *
 * - P3-1: sinal repetido durante a drenagem não interrompe o encerramento (registrado como `worker.signal_repeated`);
 *   sinal durante o boot fica pendente e o encerramento começa quando o boot termina, sem claim.
 * - TG1 por processo: handler em curso (preso numa linha travada, sem verificar o signal, como o `market.ingest` até o
 *   PR 4) → espera SG e liberação graceful com `attempts − 1`; saída 0.
 * - TG2, condição do timer: banco indisponível e encerramento que não termina → saída 1 pelo timer de prazo total
 *   (G5), sem escrita a mais; outra réplica recupera. As condições 0 e 1-por-órfão estão em s02-boot.test.ts.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, spawnWorker, withDb, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_g4_test';
let admin: pg.Client;
const children: WorkerChild[] = [];
const lockers: pg.Client[] = [];
const proxies: PgProxy[] = [];
const SG = '6'; // R-SG: SG ≥ ST/1000 + 5 = 5,4 com o ST de CHILD_PARAMS

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterEach(async () => {
  for (const l of lockers.splice(0)) await l.end().catch(() => undefined);
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  for (const p of proxies.splice(0)) await p.close().catch(() => undefined);
  await withDb(DB, (c) => c.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs')).catch(() => undefined);
});
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

const ev = (w: WorkerChild, name: string) => w.lines.filter((l) => l.event === name);

/** `jobs.cleanup` preso: uma linha antiga que ele tenta apagar fica travada pelo teste; devolve o id do job. */
async function stuckCleanupJob(): Promise<string> {
  const locker = new pg.Client({ connectionString: dbUrl(DB), application_name: 'tf_test_g4_lock' });
  await locker.connect(); lockers.push(locker);
  const old = (await locker.query("INSERT INTO jobs (type, status, finished_at) VALUES ('s02.g4_old', 'succeeded', now() - interval '30 days') RETURNING id")).rows[0].id;
  await locker.query('BEGIN');
  await locker.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [old]);
  return withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('jobs.cleanup', '{}', now() - interval '1 second') RETURNING id")).rows[0].id as string);
}
const startedJob = (id: string) => expect.poll(async () =>
  (await withDb(DB, (c) => c.query("SELECT claimed_at < locked_at AS started FROM jobs WHERE id = $1 AND status = 'running'", [id]))).rows[0]?.started ?? false,
{ timeout: 60_000, interval: 200 }).toBe(true);
const jobOf = async (id: string) => (await withDb(DB, (c) => c.query('SELECT status, attempts, last_error, lease_token FROM jobs WHERE id = $1', [id]))).rows[0];

describe('SIGTERM por processo (G4)', () => {
  it('TG1 + P3-1: handler preso que não verifica o signal → espera SG; sinal repetido não interrompe; liberação com attempts − 1 (saída pelo timer de prazo total)', async () => {
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG });
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.boot', 60_000);
    const id = await stuckCleanupJob();
    await startedJob(id);
    const t0 = Date.now();
    w.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    w.child.kill('SIGTERM'); // repetido durante a drenagem (antes do PR 3: comportamento padrão do Node, sem drenagem)
    w.child.kill('SIGINT');
    const code = (await w.exited).code;
    const took = Date.now() - t0;
    process.stdout.write(`TG1p: saída ${code} em ${took} ms; ${JSON.stringify(w.lines.filter((l) => /shutdown|stopped|orphan|released|revoke|ceiling|signal/.test(String(l.event))).map((l) => [l.event, l.reason ?? l.signal ?? l.code ?? '']))}\n`);
    // saída: a liberação acontece depois de SG, mas o handler preso segura uma conexão do pool da aplicação
    // (`db/pool.ts`, fora do protocolo e inalterado) e o `pool.end()` dele espera; quem encerra é o timer de prazo total
    // (G5): T = SG + LT + HBQ + LT = 6 + 0,2 + 1 + 0,2 = 7,4 s, saída 1 sem esperar o `pool.end()` (SA §9).
    expect(code).toBe(1);
    expect(ev(w, 'worker.shutdown_deadline')).toHaveLength(1);
    expect(ev(w, 'worker.shutdown_deadline')[0].deadline_ms).toBe(7400);
    expect(took).toBeLessThan(7400 + 3000);
    expect(took).toBeGreaterThanOrEqual(Number(SG) * 1000 - 200);
    expect(ev(w, 'worker.signal_repeated').map((l) => l.signal).sort()).toEqual(['SIGINT', 'SIGTERM']);
    expect(ev(w, 'worker.shutdown')).toHaveLength(1);
    expect(ev(w, 'job.shutdown_released').map((l) => l.reason)).toEqual(['grace_expired']);
    expect(await jobOf(id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento', lease_token: null });
  }, 180_000);

  it('P3-1: SIGTERM durante o boot → pendente; o encerramento começa ao fim do boot, sem claim; saída 0', async () => {
    const id = await withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}') RETURNING id")).rows[0].id as string);
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG });
    children.push(w);
    // o primeiro evento do boot (L15) vem depois do registro dos sinais e antes de worker.boot
    await w.waitFor((l) => typeof l.event === 'string' && l.event.startsWith('worker.sync_config'), 60_000);
    expect(ev(w, 'worker.boot')).toEqual([]);
    w.child.kill('SIGTERM');
    const code = (await w.exited).code;
    expect(code).toBe(0);
    expect(ev(w, 'worker.signal_during_boot').map((l) => l.signal)).toEqual(['SIGTERM']);
    const order = w.lines.map((l) => l.event).filter((e) => e === 'worker.signal_during_boot' || e === 'worker.boot' || e === 'worker.shutdown');
    expect(order).toEqual(['worker.signal_during_boot', 'worker.boot', 'worker.shutdown']);
    expect(await jobOf(id)).toMatchObject({ status: 'queued', attempts: 0 });
  }, 120_000);

  it('TG2 (timer): banco indisponível e encerramento que não termina → saída 1 pelo timer de prazo total; nenhuma escrita a mais; outra réplica recupera', async () => {
    let down = false;
    const px = await startPgProxy(testDbTarget(), {
      onClientMessage: async () => { if (down) await new Promise(() => undefined); return 'pass' as const; }, // tudo retido
      onCancel: () => 'drop',
    });
    proxies.push(px);
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB, px), SHUTDOWN_GRACE_SECONDS: SG });
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.boot', 60_000);
    const id = await stuckCleanupJob();
    await w.waitFor((l) => l.event === 'job.started' && l.job_id === id, 60_000); // o handler começou no processo
    const before = await jobOf(id);
    down = true;
    w.child.kill('SIGTERM');
    const code = (await w.exited).code;
    process.stdout.write(`TG2: saída ${code}; eventos: ${JSON.stringify(w.lines.filter((l) => /shutdown|stopped|orphan|released|revoke|ceiling/.test(String(l.event))).map((l) => [l.event, l.reason ?? l.code ?? '']))}\n`);
    // decisão do G4 (semântica da SA §9, passo 8): a saída depende do estado efetivo. Aqui o handler preso segura uma
    // conexão do pool da aplicação e o encerramento não termina: **1 pelo timer** (de prazo total, G5). Os casos
    // "0 sem COMMIT pendente" e "1 por órfão não confirmado" estão em s02-boot.test.ts (TG2 no próprio processo).
    expect(code).toBe(1);
    expect(ev(w, 'worker.shutdown_deadline')).toHaveLength(1);
    expect(ev(w, 'worker.stopped')).toEqual([]); // não chegou ao fim normal do encerramento
    expect(await jobOf(id)).toEqual(before); // nenhuma escrita a mais
    await lockers.splice(0)[0].end(); // solta o handler preso para a réplica seguinte
    const w2 = spawnWorker({ DATABASE_URL: dbUrl(DB) });
    children.push(w2);
    await expect.poll(async () => (await jobOf(id)).lease_token !== before.lease_token, { timeout: 90_000, interval: 250 }).toBe(true);
  }, 240_000);
});
