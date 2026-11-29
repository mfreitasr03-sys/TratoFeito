/**
 * S0.2 PR 3 (G5) — TY3 (m4): timer de prazo total em duas fases (SYSTEM_ARCHITECTURE §9, v3.6.13), por processo
 * (`src/worker.ts` real, banco descartável, todas as conexões pelo proxy de teste).
 *
 * Montagem determinística: o job `jobs.cleanup` fica preso numa linha travada pelo teste (o handler não verifica o
 * signal e segura uma conexão do `db/pool.ts`, de modo que o encerramento não termina antes de T); depois, o `COMMIT` do
 * batimento regular dorme no servidor (gatilho adiado com `pg_sleep`), estoura QT_HB e vira órfão do canal `heartbeat`;
 * o CancelRequest da contenção é descartado e a verificação é retida, então o órfão fica sem confirmação. SIGTERM com
 * SG = 6 s: T = SG + LT + HBQ + LT = 7,4 s, fase de cancelamento em T − CA = 7,2 s.
 *
 * - (m4a) o CancelRequest da fase de cancelamento passa pelo proxy (que registra o recebimento): o servidor cancela o
 *   `pg_sleep` e fecha a conexão de cancelamento **antes** de o processo sair; `worker.orphan_unresolved` com
 *   `delivery: 'confirmed'`; saída 1 em T.
 * - (m4b) o proxy aceita a conexão de cancelamento sem ler nem fechar: saída 1 em T com `delivery: 'not_confirmed'`; o
 *   `pg_sleep` continuava no servidor no instante da saída.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, spawnWorker, withDb, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_g5_test';
let admin: pg.Client;
const children: WorkerChild[] = [];
const lockers: pg.Client[] = [];
const proxies: PgProxy[] = [];
const SG = '6';
const T = 7400;

beforeAll(async () => {
  admin = await adminClient();
  await createWorkerDb(admin, DB);
  await withDb(DB, async (c) => {
    await c.query('CREATE TABLE public.tf_test_g5_arm (on_ boolean)');
    await c.query('GRANT SELECT ON public.tf_test_g5_arm TO PUBLIC');
    await c.query(`CREATE FUNCTION public.tf_test_g5_sleep() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF EXISTS (SELECT 1 FROM public.tf_test_g5_arm) THEN PERFORM pg_sleep(60); END IF; RETURN NULL; END $$`);
    await c.query(`CREATE CONSTRAINT TRIGGER tf_test_g5_sleep AFTER UPDATE ON public.jobs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (NEW.type = 'jobs.cleanup' AND NEW.status = 'running') EXECUTE FUNCTION public.tf_test_g5_sleep()`);
  });
}, 120_000);
afterEach(async () => {
  for (const l of lockers.splice(0)) await l.end().catch(() => undefined);
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  for (const p of proxies.splice(0)) await p.close().catch(() => undefined);
  await withDb(DB, (c) => c.query("DELETE FROM public.tf_test_g5_arm; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND application_name LIKE 'tfp1:%'; DELETE FROM job_prestart_evidence; DELETE FROM jobs")).catch(() => undefined);
});
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

const sleeping = async () => (await withDb(DB, (c) => c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'"))).rows[0].n as number;

async function scenario(cancelVerdict: 'pass' | 'hold') {
  let armed = false;
  let cancels = 0;
  const timerCancelAt: number[] = [];
  const px = await startPgProxy(testDbTarget(), {
    // armado: conexões novas do protocolo retidas (a verificação da contenção nunca abre)
    onConnection: (_c, startup) => (armed && startup.bytes.includes('tfp1:') ? new Promise<void>(() => {}) : undefined),
    // o primeiro CancelRequest depois de armado é o da contenção (descartado); os seguintes são da fase do timer
    onCancel: () => {
      if (!armed) return 'pass';
      cancels++;
      if (cancels === 1) return 'drop';
      timerCancelAt.push(Date.now());
      return cancelVerdict;
    },
  });
  proxies.push(px);
  // CC = 0: o servidor não percebe a conexão suspeita destruída pela contenção, e o pg_sleep do COMMIT órfão só termina
  // por um CancelRequest (o do timer, em (m4a)); com CC ativo, ele terminaria sozinho e (m4a)/(m4b) não se distinguiriam
  const w = spawnWorker({ DATABASE_URL: dbUrl(DB, px), SHUTDOWN_GRACE_SECONDS: SG, WORKER_CLIENT_CONNECTION_CHECK_MS: '0' });
  children.push(w);
  await w.waitFor((l) => l.event === 'worker.boot', 60_000);
  // job preso: jobs.cleanup tenta apagar uma linha travada pelo teste
  const locker = new pg.Client({ connectionString: dbUrl(DB), application_name: 'tf_test_g5_lock' });
  await locker.connect(); lockers.push(locker);
  const old = (await locker.query("INSERT INTO jobs (type, status, finished_at) VALUES ('s02.g5_old', 'succeeded', now() - interval '30 days') RETURNING id")).rows[0].id;
  await locker.query('BEGIN');
  await locker.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [old]);
  const id = await withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('jobs.cleanup', '{}', now() - interval '1 second') RETURNING id")).rows[0].id as string);
  await w.waitFor((l) => l.event === 'job.started' && l.job_id === id, 60_000);
  // o COMMIT do próximo batimento regular dorme no servidor e vira órfão (contenção sem confirmação)
  armed = true;
  await withDb(DB, (c) => c.query('INSERT INTO public.tf_test_g5_arm VALUES (true)'));
  await w.waitFor((l) => l.event === 'worker.containment_cancel', 30_000);
  expect(await sleeping()).toBe(1);
  const t0 = Date.now();
  w.signal('SIGTERM');
  // enquanto o processo ainda vive, depois da fase de cancelamento: o pg_sleep continua? (m4a: não; m4b: sim)
  let sleepingBeforeExit: number | undefined;
  let alive = true;
  void w.exited.then(() => { alive = false; });
  const watch = (async () => {
    await expect.poll(() => timerCancelAt.length > 0 || !alive, { timeout: 20_000, interval: 10 }).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    if (alive) sleepingBeforeExit = await sleeping();
  })();
  const r = await w.exited;
  const exitedAt = Date.now();
  await watch;
  return { w, r, t0, exitedAt, timerCancelAt, sleepingBeforeExit, px };
}

const ev = (w: WorkerChild, name: string) => w.lines.filter((l) => l.event === name);

describe('TY3 (m4) — timer de prazo total em duas fases (G5)', () => {
  it('(m4a) entrega confirmada: CancelRequest em T − CA recebido pelo proxy e pelo servidor antes da saída; pg_sleep cancelado; saída 1 em T', async () => {
    const s = await scenario('pass');
    expect(s.r.code).toBe(1);
    const took = s.exitedAt - s.t0;
    expect(took).toBeGreaterThanOrEqual(T - 300);
    expect(took).toBeLessThan(T + 2500);
    expect(s.timerCancelAt).toHaveLength(1);
    expect(s.timerCancelAt[0] - s.t0).toBeGreaterThanOrEqual(T - 200 - 300); // fase de cancelamento em T − CA
    expect(s.timerCancelAt[0]).toBeLessThan(s.exitedAt); // recebido antes de o processo sair
    expect(s.sleepingBeforeExit).toBe(0); // o servidor cancelou o pg_sleep do COMMIT órfão
    expect(ev(s.w, 'worker.shutdown_cancel_phase')[0]).toMatchObject({ deadline_ms: T, commits: 1 });
    const ou = ev(s.w, 'worker.orphan_unresolved');
    expect(ou).toHaveLength(1);
    expect(ou[0]).toMatchObject({ reason: 'shutdown_deadline' });
    expect(ou[0].orphans).toEqual([expect.objectContaining({ channel: 'heartbeat', delivery: 'confirmed' })]);
    expect(ev(s.w, 'worker.shutdown_deadline')[0]).toMatchObject({ deadline_ms: T, orphans: 1 });
    expect(ev(s.w, 'worker.stopped')).toEqual([]);
  }, 240_000);

  it('(m4b) entrega não confirmada: o proxy aceita o CancelRequest sem ler nem fechar → saída 1 em T; pg_sleep ainda ativo na saída', async () => {
    const s = await scenario('hold');
    expect(s.r.code).toBe(1);
    const took = s.exitedAt - s.t0;
    expect(took).toBeGreaterThanOrEqual(T - 300);
    expect(took).toBeLessThan(T + 2500);
    expect(s.timerCancelAt).toHaveLength(1);
    expect(s.sleepingBeforeExit).toBe(1);
    const ou = ev(s.w, 'worker.orphan_unresolved');
    expect(ou).toHaveLength(1);
    expect(ou[0].orphans).toEqual([expect.objectContaining({ channel: 'heartbeat', delivery: 'not_confirmed' })]);
    expect(ev(s.w, 'worker.shutdown_deadline')[0]).toMatchObject({ deadline_ms: T, orphans: 1 });
  }, 240_000);
});
