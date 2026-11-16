import os from 'node:os';
import { one, query, pool } from '../db/pool.js';
import type { Queryable } from '../db/pool.js';
import { logger } from './logger.js';

export type JobHandler = (payload: any, ctx: { jobId: string; attempt: number }) => Promise<void>;
export interface JobRow { id: string; type: string; payload: any; attempts: number; max_attempts: number }

const handlers = new Map<string, JobHandler>();
export const registerHandler = (type: string, h: JobHandler) => { handlers.set(type, h); };
export const clearHandlers = () => handlers.clear();

/** Tempo máximo que um job pode ficar "running" antes de ser considerado órfão (worker morreu). */
export const VISIBILITY_TIMEOUT_SECONDS = 15 * 60;
const BACKOFF_BASE_SECONDS = 30;
const backoffSeconds = (attempt: number) => Math.min(BACKOFF_BASE_SECONDS * 2 ** (attempt - 1), 6 * 3600);

/** Enfileira um job. Com `dedupKey`, se já houver um ativo (queued/running) igual, nada é criado (devolve null). */
export async function enqueue(type: string, payload: unknown = {}, opts: { runAt?: Date; dedupKey?: string; maxAttempts?: number } = {}, db: Queryable = pool) {
  const row = await one<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, dedup_key, max_attempts)
     VALUES ($1, $2, COALESCE($3, now()), $4, COALESCE($5, 5))
     ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
     RETURNING id`, [type, JSON.stringify(payload), opts.runAt ?? null, opts.dedupKey ?? null, opts.maxAttempts ?? null], db);
  return row?.id ?? null;
}

/** Reenfileira jobs cujo worker sumiu sem concluir. Conta como tentativa consumida. */
async function recoverStale() {
  await query(
    `UPDATE jobs SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
            finished_at = CASE WHEN attempts >= max_attempts THEN now() END,
            last_error = 'worker perdido (timeout de visibilidade)', locked_at = NULL, locked_by = NULL
      WHERE status = 'running' AND locked_at < now() - ($1 || ' seconds')::interval`, [String(VISIBILITY_TIMEOUT_SECONDS)]);
}

/** Pega UM job pronto. SKIP LOCKED permite vários workers sem disputar o mesmo job. */
async function claim(workerId: string): Promise<JobRow | null> {
  return one<JobRow>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_at = now(), locked_by = $1
      WHERE id = (SELECT id FROM jobs WHERE status = 'queued' AND run_at <= now() ORDER BY run_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, type, payload, attempts, max_attempts`, [workerId]);
}

async function finish(job: JobRow, err?: Error) {
  if (!err) {
    await query(`UPDATE jobs SET status = 'succeeded', finished_at = now(), locked_at = NULL, locked_by = NULL, last_error = NULL WHERE id = $1`, [job.id]);
    return;
  }
  const dead = job.attempts >= job.max_attempts;
  await query(
    `UPDATE jobs SET status = $2, last_error = $3, locked_at = NULL, locked_by = NULL,
            finished_at = CASE WHEN $2 = 'dead' THEN now() END,
            run_at = CASE WHEN $2 = 'queued' THEN now() + ($4 || ' seconds')::interval ELSE run_at END
      WHERE id = $1`, [job.id, dead ? 'dead' : 'queued', err.message.slice(0, 1000), String(backoffSeconds(job.attempts))]);
}

/** Executa no máximo um job. Devolve false quando não havia nada para fazer. */
export async function runOne(workerId = `${os.hostname()}:${process.pid}`): Promise<boolean> {
  const job = await claim(workerId);
  if (!job) return false;
  const handler = handlers.get(job.type);
  try {
    if (!handler) throw new Error(`sem handler para o job "${job.type}"`);
    await handler(job.payload, { jobId: job.id, attempt: job.attempts });
    await finish(job);
  } catch (e) {
    logger.error({ err: (e as Error).message, jobId: job.id, type: job.type, attempt: job.attempts }, 'job falhou');
    await finish(job, e as Error);
  }
  return true;
}

export async function registerSchedule(name: string, type: string, intervalSeconds: number, payload: unknown = {}) {
  await query(
    `INSERT INTO job_schedules (name, type, interval_seconds, payload) VALUES ($1,$2,$3,$4)
     ON CONFLICT (name) DO UPDATE SET type = EXCLUDED.type, interval_seconds = EXCLUDED.interval_seconds, payload = EXCLUDED.payload`,
    [name, type, intervalSeconds, JSON.stringify(payload)]);
}

/** Enfileira agendamentos vencidos. Seguro com vários workers: o UPDATE ... RETURNING só atende um deles por janela. */
export async function enqueueDueSchedules() {
  const due = await query<{ name: string; type: string; payload: any }>(
    `UPDATE job_schedules SET last_enqueued_at = now()
      WHERE enabled AND (last_enqueued_at IS NULL OR last_enqueued_at <= now() - (interval_seconds || ' seconds')::interval)
      RETURNING name, type, payload`);
  for (const s of due) await enqueue(s.type, s.payload, { dedupKey: `schedule:${s.name}` });
  return due.length;
}

/** Laço do worker. `stop()` termina o job em andamento e sai. */
export function startWorker(opts: { pollMs?: number } = {}) {
  const pollMs = opts.pollMs ?? 2000;
  let running = true;
  const loop = (async () => {
    let lastMaintenance = 0;
    while (running) {
      try {
        if (Date.now() - lastMaintenance > 30_000) { await recoverStale(); await enqueueDueSchedules(); lastMaintenance = Date.now(); }
        const did = await runOne();
        if (!did) await new Promise((r) => setTimeout(r, pollMs));
      } catch (e) {
        logger.error({ err: (e as Error).message }, 'erro no laço do worker');
        await new Promise((r) => setTimeout(r, pollMs));
      }
    }
  })();
  return { stop: async () => { running = false; await loop; } };
}

export { recoverStale };
