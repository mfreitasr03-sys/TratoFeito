import { one, query, pool } from '../db/pool.js';
import type { Queryable } from '../db/pool.js';
import type { JobIngestPort } from './ingest-port.js';

/**
 * Fila de jobs: enfileiramento, registro de handlers e agendas. A posse dos jobs (claim com token e lease, heartbeat,
 * conclusão e falha por revogação com CAS, recuperação em duas instruções) é do protocolo S0.2
 * (`src/worker/protocol/runtime/`, SYSTEM_ARCHITECTURE §5 e §9); a fila anterior, sem lease (claim com `now()`,
 * `UPDATE … WHERE id` sem CAS e recuperação por `locked_at` + 15 min), foi retirada no PR 2c-2.
 *
 * `ctx.signal` é abortado quando o worker perde a posse do job; até o PR 4 nenhum handler o verifica (SA §9, janela).
 * `ctx.ingest` (PR 4, H2; D4-8) é o porto das unidades de dados do caminho J, implementado pelo runtime do protocolo:
 * o `market.ingest` o usa, e nenhum handler importa o protocolo.
 */
export interface JobContext { jobId: string; attempt: number; signal: AbortSignal; ingest: JobIngestPort }
export type JobHandler = (payload: any, ctx: JobContext) => Promise<void>;

const handlers = new Map<string, JobHandler>();
export const registerHandler = (type: string, h: JobHandler) => { handlers.set(type, h); };
export const clearHandlers = () => handlers.clear();
/** Handler registrado para o tipo (injetado no runtime do protocolo). */
export const handlerFor = (type: string): JobHandler | undefined => handlers.get(type);

/** Enfileira um job. Com `dedupKey`, se já houver um ativo (queued/running) igual, nada é criado (devolve null). */
export async function enqueue(type: string, payload: unknown = {}, opts: { runAt?: Date; dedupKey?: string; maxAttempts?: number } = {}, db: Queryable = pool) {
  const row = await one<{ id: string }>(
    `INSERT INTO jobs (type, payload, run_at, dedup_key, max_attempts)
     VALUES ($1, $2, COALESCE($3, now()), $4, COALESCE($5, 5))
     ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
     RETURNING id`, [type, JSON.stringify(payload), opts.runAt ?? null, opts.dedupKey ?? null, opts.maxAttempts ?? null], db);
  return row?.id ?? null;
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
