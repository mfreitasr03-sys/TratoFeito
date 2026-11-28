/**
 * Cenário de substituição depois de SIGKILL (S0.2 PR 2c-2, F5; TY3 (m5) e (m12)).
 *
 * 1. Worker real (`src/worker.ts`) com todas as conexões pelo proxy de teste, que descarta o CancelRequest e, quando o
 *    cliente some, mantém o lado do servidor aberto (o servidor não percebe a morte do processo).
 * 2. Depois do `worker.boot`, o `application_name` dele entra em `f5_stuck`: o `COMMIT` do primeiro claim dele roda o
 *    gatilho de restrição adiada com `pg_sleep` e fica preso (`active`, `Timeout`/`PgSleep`), segurando a linha do job.
 * 3. SIGKILL do grupo do processo; o órfão continua no servidor.
 * 4. Substituto pelo ponto de entrada de teste (`worker-child-entry.ts`: mesmo `startWorkerProcess`, varredura com o
 *    predicado `PgSleep`), conexão direta.
 *
 * Evidência: registro de escritas por instrução com instante e `application_name` (`f4_write_log`), estado da sessão
 * presa em `pg_stat_activity` (amostrada a cada 100 ms), `jobs` e os eventos dos dois processos.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import pg from 'pg';
import { expect } from 'vitest';
import { startPgProxy, testDbTarget, type PgProxy } from './pg-proxy.js';
import { createWorkerDb, dbUrl, events, spawnWorker, timedWrites, withDb, type WorkerChild } from './worker-process.js';

export async function createSubstituteDb(admin: pg.Client, db: string): Promise<void> {
  await createWorkerDb(admin, db);
  await withDb(db, async (c) => {
    await c.query('CREATE TABLE f5_stuck (app text PRIMARY KEY)');
    await c.query(`CREATE FUNCTION f5_stuck_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.status = 'running' AND EXISTS (SELECT 1 FROM f5_stuck s WHERE s.app = current_setting('application_name')) THEN PERFORM pg_sleep(300); END IF;
      RETURN NULL; END $$`);
    await c.query('CREATE CONSTRAINT TRIGGER f5_stuck AFTER UPDATE ON jobs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION f5_stuck_fn()');
  });
}

export interface StuckSession { pid: number; app: string; startedAt: number }

export interface Scenario {
  readonly first: WorkerChild;
  readonly firstId: string;
  readonly stuck: StuckSession;
  readonly killedAt: number;
  readonly sub: WorkerChild;
  readonly subSpawnedAt: number;
  /** Instante em que a sessão presa deixou de aparecer em `pg_stat_activity` (amostra de 100 ms). */
  gone(): Promise<number>;
  /** Sessões `tfp1:` do primeiro processo ainda abertas (mantidas pelo proxy). */
  firstSessions(): Promise<number>;
  close(): Promise<void>;
}

/** Executa os passos 1–4; `firstEnv`/`subEnv`: parâmetros de cada processo (válidos pelas regras do PR 2). */
export async function runSubstitution(db: string, firstEnv: Record<string, string>, subEnv: Record<string, string>): Promise<Scenario> {
  const proxy: PgProxy = await startPgProxy(testDbTarget(), { onCancel: () => 'drop', onClientEnd: () => 'hold' });
  const first = spawnWorker({ DATABASE_URL: dbUrl(db, proxy), ...firstEnv });
  let sub: WorkerChild | undefined;
  let sampler: NodeJS.Timeout | undefined;
  const close = async () => {
    if (sampler) clearInterval(sampler);
    first.kill(); sub?.kill();
    await first.exited; await sub?.exited;
    await proxy.close();
  };
  try {
    const boot = await first.waitFor((l) => l.event === 'worker.boot', 30_000);
    const firstId = boot.worker_id as string;
    const app = `tfp1:${firstId}`;
    await withDb(db, (c) => c.query('INSERT INTO f5_stuck VALUES ($1)', [app]));
    let stuck: StuckSession | undefined;
    await expect.poll(async () => {
      const r = await withDb(db, (c) => c.query(`SELECT pid, (extract(epoch FROM query_start) * 1000)::float8 AS qs FROM pg_stat_activity
        WHERE application_name = $1 AND state = 'active' AND wait_event_type = 'Timeout' AND wait_event = 'PgSleep' AND query = 'COMMIT'`, [app]));
      if (r.rows[0]) stuck = { pid: r.rows[0].pid as number, app, startedAt: r.rows[0].qs as number };
      return stuck !== undefined;
    }, { timeout: 120_000, interval: 100 }).toBe(true);
    first.kill(); // SIGKILL do grupo
    await first.exited;
    const killedAt = Date.now();
    const subSpawnedAt = Date.now();
    sub = spawnWorker({ DATABASE_URL: dbUrl(db), ...subEnv }, 'tests/support/worker-child-entry.ts');
    // amostragem da sessão presa
    let goneAt: number | undefined;
    const sample = new pg.Client({ connectionString: dbUrl(db), application_name: 'tf_test_f4_check' });
    await sample.connect();
    const tick = async () => {
      if (goneAt) return;
      const r = await sample.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [stuck!.pid]).catch(() => undefined);
      if (r && r.rowCount === 0) goneAt = Date.now();
    };
    sampler = setInterval(() => { void tick(); }, 100);
    const s = sub;
    return {
      first, firstId, stuck: stuck!, killedAt, sub: s, subSpawnedAt,
      gone: async () => { await expect.poll(() => goneAt, { timeout: 120_000, interval: 100 }).toBeDefined(); return goneAt!; },
      firstSessions: async () => (await withDb(db, (c) => c.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [app]))).rows[0].n as number,
      close: async () => { await close(); await sample.end().catch(() => undefined); },
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/** Invariantes comuns depois da retomada: cada job executado uma vez, pelo substituto, com uma tentativa, sem devolução. */
export async function expectSingleExecution(db: string, sc: Scenario): Promise<void> {
  const jobs = (await withDb(db, (c) => c.query('SELECT id, status, attempts, prestart_returns, lease_token FROM jobs ORDER BY created_at'))).rows;
  expect(jobs.length).toBeGreaterThanOrEqual(1);
  for (const j of jobs) {
    expect(j).toMatchObject({ status: 'succeeded', attempts: 1, prestart_returns: 0 });
    expect(events(sc.sub, 'job.started').filter((e) => e.job_id === j.id)).toHaveLength(1);
  }
  expect(events(sc.first, 'job.started')).toEqual([]); // o claim do primeiro nunca confirmou
  const ws = await timedWrites(db);
  // o claim preso foi desfeito: nada dele ficou em jobs. PR 3 (G3, D3-7): os INSERT em jobs do primeiro worker são do
  // schedules_enqueue (agendas, agora uma unidade do protocolo; antes, pelo pool da aplicação, fora do tfp1:) e ficam fora
  expect(ws.filter((w) => w.app === sc.stuck.app && w.table_name === 'jobs' && w.operation !== 'INSERT')).toEqual([]);
}
