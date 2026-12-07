/**
 * Corpo das métricas da run — unidade `run_metrics` (SYSTEM_ARCHITECTURE §3.3 e §3.4; PR 4, H6), no **módulo de
 * corpos**: compartilhado pelo caminho J (unidade `run_metrics`, `units/ingest.ts`) e pelo caminho D (o
 * `saveRunMetrics` de sempre, em autocommit pelo `db/pool.ts`, via `telemetry.service.ts`). Não importa `pg` nem
 * `db/pool.js` e não abre, confirma nem desfaz transação (S3).
 *
 * As métricas continuam **fora** da transação da coleta (decisão S0 preservada), numa transação própria, e nunca
 * lançam (quem chama trata o desfecho). Ordem (§2 e §3.3):
 * 1. caminho J: posse do job — a instrução (2) da §3.3, `SELECT 1 FROM jobs … FOR KEY SHARE` com token e
 *    `status='running'`, **sem** conferir o prazo do lease (como na TX3); 0 linhas → nada é gravado e a run fica
 *    sem métrica (semântica S0: "não medida"); retorno normal, sem escrita;
 * 2. `INSERT` em `market_run_metrics`, idempotente por `run_id` (a primeira gravação vence).
 * Caminho D: só o `INSERT` (não há job).
 */
import type { RunMetricsRequest } from '../../shared/ingest-port.js';
import { TXF_JOB_FENCE_SQL } from './run-close.js';
import type { Tx1Job } from './run-claim.js';
import type { TxHandle } from './run-orphans.js';

export const RUN_METRICS_INSERT_SQL = `INSERT INTO market_run_metrics (run_id, coverage, observed_before, matched, reappeared_after_absence, created, duplicates_in_run, gap_buckets, pages,
                                       ingest_interval_seconds, finished_cleanly, scheme_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (run_id) DO NOTHING RETURNING run_id`;

/** Parâmetros posicionais de `RUN_METRICS_INSERT_SQL` (os mesmos valores que o `saveRunMetrics` sempre gravou). */
export function runMetricsParams(i: RunMetricsRequest): unknown[] {
  return [i.runId, i.coverage, i.observedBefore, i.matched, i.reappeared, i.created, i.duplicates, i.gapBuckets,
    i.pages, i.intervalSeconds, i.finishedCleanly, i.schemeVersion];
}

export interface RunMetricsBodyInput extends RunMetricsRequest {
  /** Posse do caminho J; `null` = caminho D. */
  readonly job: Tx1Job | null;
}

/** Métricas da run: devolve se gravou (`false` sem posse no caminho J, ou com a linha já existente). Exceção = ROLLBACK de quem chama. */
export async function runMetricsBody(tx: TxHandle, i: RunMetricsBodyInput): Promise<boolean> {
  if (i.job && !(await tx.query(TXF_JOB_FENCE_SQL, [i.job.id, i.job.token])).rowCount) return false;
  const r = await tx.query(RUN_METRICS_INSERT_SQL, runMetricsParams(i));
  return (r.rowCount ?? 0) > 0;
}
