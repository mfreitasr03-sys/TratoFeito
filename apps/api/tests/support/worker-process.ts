/**
 * Worker real (`src/worker.ts`) como processo filho, para os testes de processo da S0.2 (PR 2c-2, F4): banco
 * descartável migrado com registro de escritas, parâmetros reduzidos e válidos pelas regras do PR 2, log estruturado
 * (pino, JSON por linha) lido da saída padrão.
 *
 * O filho roda com `node --import tsx` (um único processo: o `pid` do `worker.boot` é o do filho), em grupo próprio,
 * encerrado no fim. A URL e a senha nunca vão para a saída dos testes. Só é importado por arquivos de `apps/api/tests/`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Parâmetros reduzidos e válidos (R-TTL, R-HB, R-HBT, R-SF, R-G, R-LT, R-IT, C1, C3): QT = 600 ms; TTL + G = 35 s. */
export const CHILD_PARAMS: Readonly<Record<string, string>> = Object.freeze({
  JOB_LEASE_SECONDS: '30', JOB_HEARTBEAT_SECONDS: '5', JOB_HEARTBEAT_LOCK_TIMEOUT_MS: '300', JOB_HEARTBEAT_QUERY_TIMEOUT_MS: '1000',
  JOB_SELF_FENCE_SECONDS: '11', JOB_RECOVERY_GRACE_SECONDS: '5', WORKER_LOCK_TIMEOUT_MS: '200', WORKER_STATEMENT_TIMEOUT_MS: '400',
  WORKER_IDLE_IN_TX_TIMEOUT_MS: '5000',
  // PR 3 (D3-7): R-MI exige MI ≤ TTL/2 = 15 com TTL 30 (o default 30 violaria); MJ ≤ MI/2
  JOB_MAINTENANCE_INTERVAL_SECONDS: '10', JOB_MAINTENANCE_JITTER_SECONDS: '2',
  // PR 4 (H1, D4-3): R-BT exige BT ≥ ST/1000 e C2 exige BT + ST/1000 < TTL + G (35 com TTL 30 e G 5); o default 45 violaria
  // a C2. 15 vale para todos os ST usados nos testes de processo (0,4 s a 15 s com TTL 30 e G 5; até 20 s com TTL 60 e G 10)
  BATCH_TX_MAX_SECONDS: '15',
});

export function dbUrl(db: string, via?: { port: number }, query = ''): string {
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${db}`;
  if (via) { u.hostname = '127.0.0.1'; u.port = String(via.port); }
  u.search = query;
  return u.toString();
}

export interface LogLine { event?: string; level?: number; msg?: string; [k: string]: unknown }

export interface WorkerChild {
  readonly child: ChildProcess;
  readonly lines: LogLine[];
  stderr(): string;
  /** Resolve com a primeira linha que satisfaz `pred` (inclusive as já recebidas); rejeita no prazo ou na saída. */
  waitFor(pred: (l: LogLine) => boolean, timeoutMs: number): Promise<LogLine>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly alive: boolean;
  signal(s: NodeJS.Signals): void;
  kill(): void;
}

export function events(w: WorkerChild, name: string): LogLine[] { return w.lines.filter((l) => l.event === name); }

/**
 * `script`: `src/worker.ts` (produção, log pelo pino com `NODE_ENV=development`) ou o ponto de entrada de teste
 * `tests/support/worker-child-entry.ts` (mesmo `startWorkerProcess`, com o predicado `PgSleep` na varredura e eventos
 * em JSON na saída padrão; exige `NODE_ENV=test`).
 */
export function spawnWorker(env: Record<string, string | undefined>, script = 'src/worker.ts', nodeArgs: readonly string[] = []): WorkerChild {
  const nodeEnv = script === 'src/worker.ts' ? 'development' : 'test';
  // `nodeArgs` (PR 4, H4, TJD1): opções do Node depois do tsx (por exemplo, um `--import` de instrumentação de teste)
  const child = spawn(process.execPath, ['--import', 'tsx', ...nodeArgs, script], {
    cwd: apiDir,
    env: { ...process.env, NODE_ENV: nodeEnv, LOG_LEVEL: 'info', ...CHILD_PARAMS, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const lines: LogLine[] = [];
  let err = '';
  let buf = '';
  let done = false;
  const waiters = new Set<() => void>();
  child.stdout!.on('data', (d) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { lines.push(JSON.parse(raw) as LogLine); } catch { lines.push({ msg: raw }); }
    }
    for (const w of [...waiters]) w();
  });
  child.stderr!.on('data', (d) => { err += d; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => { done = true; for (const w of [...waiters]) w(); resolve({ code, signal }); });
  });
  const killGroup = (s: NodeJS.Signals) => { try { process.kill(-child.pid!, s); } catch { /* já terminou */ } };
  return {
    child, lines,
    stderr: () => err.replace(/postgres(ql)?:\/\/[^\s"]*/g, '<url>'),
    waitFor: (pred, timeoutMs) => new Promise((resolve, reject) => {
      const check = () => {
        const hit = lines.find(pred);
        if (hit) { cleanup(); resolve(hit); return; }
        if (done) { cleanup(); reject(new Error(`processo terminou sem a linha esperada; últimas: ${JSON.stringify(lines.slice(-5).map((l) => l.event ?? l.msg))}`)); }
      };
      const t = setTimeout(() => { cleanup(); reject(new Error(`prazo de ${timeoutMs} ms sem a linha esperada; últimas: ${JSON.stringify(lines.slice(-5).map((l) => l.event ?? l.msg))}`)); }, timeoutMs);
      const cleanup = () => { clearTimeout(t); waiters.delete(check); };
      waiters.add(check);
      check();
    }),
    exited,
    get alive() { return !done; },
    signal: (s) => { try { child.kill(s); } catch { /* já terminou */ } },
    kill: () => killGroup('SIGKILL'),
  };
}

/** Cria o banco descartável, aplica as migrations (CLI real) e instala o registro de escritas por instrução. */
export async function createWorkerDb(admin: pg.Client, db: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${db}`);
  const m = spawn(process.execPath, ['--import', 'tsx', 'src/db/migrate.ts'], { cwd: apiDir, env: { ...process.env, DATABASE_URL: dbUrl(db) }, stdio: 'ignore' });
  const code = await new Promise<number | null>((r) => m.on('close', r));
  if (code !== 0) throw new Error('migração do banco descartável falhou');
  const c = new pg.Client({ connectionString: dbUrl(db) });
  await c.connect();
  try {
    await c.query('CREATE TABLE f4_write_log (seq bigserial PRIMARY KEY, table_name text NOT NULL, operation text NOT NULL, app text NOT NULL, at timestamptz NOT NULL DEFAULT clock_timestamp())');
    await c.query(`CREATE FUNCTION f4_log() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO f4_write_log (table_name, operation, app) VALUES (TG_TABLE_NAME, TG_OP, current_setting('application_name')); RETURN NULL; END $$`);
    for (const t of ['jobs', 'job_schedules', 'worker_commit_probe', 'job_prestart_evidence']) {
      await c.query(`CREATE TRIGGER f4_log AFTER INSERT OR UPDATE OR DELETE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION f4_log()`);
    }
  } finally { await c.end(); }
}

export async function withDb<T>(db: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: dbUrl(db), application_name: 'tf_test_f4_check' });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

export const writes = (db: string) => withDb(db, async (c) => (await c.query('SELECT table_name, operation, app FROM f4_write_log ORDER BY seq')).rows as { table_name: string; operation: string; app: string }[]);
/** Escritas com o instante (ms desde a época) do registro. */
export const timedWrites = (db: string) => withDb(db, async (c) => (await c.query('SELECT table_name, operation, app, (extract(epoch FROM at) * 1000)::float8 AS at FROM f4_write_log ORDER BY seq')).rows as { table_name: string; operation: string; app: string; at: number }[]);
