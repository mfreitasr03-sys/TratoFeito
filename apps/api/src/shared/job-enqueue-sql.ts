/**
 * SQL do enfileiramento de jobs, compartilhado (S0.2 PR 4, H3; decisão D-H3-2, extração mecânica autorizada como
 * ampliação da D4-4): usado por `enqueue()` (`shared/jobs.ts`) e pelo corpo da TX3 (`worker/bodies/run-finalize.ts`),
 * que enfileira o retry do `rate_limited` só com o CAS da run confirmado na mesma transação (SA §3.3 e §3.5).
 *
 * Módulo puro: não importa `db/pool.ts` nem `pg` (o corpo da TX3 não pode carregar o pool da aplicação; S3).
 * O texto e a deduplicação são os de sempre: com `dedupKey`, se já houver um job ativo (queued/running) com a mesma
 * chave, nada é criado e o `RETURNING` não devolve linha.
 */
export const ENQUEUE_JOB_SQL = `INSERT INTO jobs (type, payload, run_at, dedup_key, max_attempts)
     VALUES ($1, $2, COALESCE($3, now()), $4, COALESCE($5, 5))
     ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
     RETURNING id`;

export interface EnqueueOptions { runAt?: Date; dedupKey?: string; maxAttempts?: number }

/** Parâmetros posicionais de `ENQUEUE_JOB_SQL` (mesma conversão de sempre: payload em JSON, ausentes como nulos). */
export function enqueueJobParams(type: string, payload: unknown = {}, opts: EnqueueOptions = {}): unknown[] {
  return [type, JSON.stringify(payload), opts.runAt ?? null, opts.dedupKey ?? null, opts.maxAttempts ?? null];
}
