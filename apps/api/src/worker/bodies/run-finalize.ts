/**
 * Corpo da TX3 — finalização atômica (SYSTEM_ARCHITECTURE §3.3 e §3.5; PR 4, H3), no **módulo de corpos**:
 * compartilhado pelo caminho J (unidade `tx3`, `units/ingest.ts`) e pelo caminho D (`withTransaction` de `db/pool.ts`,
 * só em testes e scripts). Não importa `pg` nem `db/pool.js`, não abre, confirma nem desfaz transação (S3); o
 * enfileiramento usa só o SQL puro de `shared/job-enqueue-sql.ts` (D-H3-2).
 *
 * Ordem fixa (locks R → J → U → F → L → `UPDATE` de R já travado, §2):
 * 1. R `FOR NO KEY UPDATE` com o fence da run (`status='running'`, `job_id`, `job_lease_token`; D: `job_id IS NULL`);
 *    0 linhas → `RunFenceMissError` (no caminho J, a unidade relê a run; SA §3.3, NV9);
 * 2. caminho J: J `FOR KEY SHARE` com token e `status='running'`, **sem** prazo do lease (B4); 0 linhas → posse perdida;
 * 3. feed de arquivo: CAS do upload (`ready` e `run_id` = a run) para `ingested` (+ `ingested_at`) ou `failed`
 *    (+ mensagem); exatamente 1 linha;
 * 4. feed de arquivo: `DELETE` das linhas brutas, só depois do CAS do upload;
 * 5. coleta completa: ausências (`missed_runs`, disponibilidade, mudanças), com o SQL de sempre;
 * 6. `UPDATE` da run (CAS): exatamente 1 linha;
 * 7. `rate_limited`: `enqueue` do retry, só depois do CAS da run com 1 linha.
 * Qualquer exceção = ROLLBACK de tudo por quem chama.
 */
import { ENQUEUE_JOB_SQL, enqueueJobParams } from '../../shared/job-enqueue-sql.js';
import { LeaseLostError, RunFenceMissError, Tx3CasError, type Tx3Request } from '../../shared/ingest-port.js';
import type { TxHandle } from './run-orphans.js';
import type { Tx1Job } from './run-claim.js';

export const TX3_RUN_FENCE_J_SQL =
  "SELECT id FROM market_ingestion_runs WHERE id=$1 AND status='running' AND job_id=$2 AND job_lease_token=$3 FOR NO KEY UPDATE";
export const TX3_RUN_FENCE_D_SQL =
  "SELECT id FROM market_ingestion_runs WHERE id=$1 AND status='running' AND job_id IS NULL FOR NO KEY UPDATE";
export const TX3_JOB_FENCE_SQL = "SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR KEY SHARE";
export const TX3_UPLOAD_INGESTED_SQL =
  "UPDATE market_feed_uploads SET status='ingested', ingested_at=clock_timestamp() WHERE id=$1 AND status='ready' AND run_id=$2";
export const TX3_UPLOAD_FAILED_SQL =
  "UPDATE market_feed_uploads SET status='failed', error_message=$3 WHERE id=$1 AND status='ready' AND run_id=$2";
export const TX3_DELETE_ROWS_SQL = 'DELETE FROM market_feed_rows WHERE upload_id = $1';
/** Ausências (S0.1, sem mudança de texto): quem não foi visto numa coleta completa acumula uma ausência. */
export const TX3_ABSENCES_SQL = `UPDATE market_listings SET missed_runs = missed_runs + 1, updated_at = now()
          WHERE source_id = $1 AND observed_status = 'observed' AND last_seen_at < $2 RETURNING id, missed_runs`;
export const TX3_NOT_SEEN_SQL = `UPDATE market_listings SET observed_status = 'not_seen', updated_at = now() WHERE id = ANY($1::uuid[])`;
export const TX3_NOT_SEEN_CHANGES_SQL = `INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value)
           SELECT x, $2, 'availability', '{"observedStatus":"observed"}'::jsonb, $3::jsonb FROM unnest($1::uuid[]) AS x`;
export const TX3_RUN_CAS_J_SQL = `UPDATE market_ingestion_runs SET status=$2, complete=$3, finished_at=clock_timestamp(), error_code=$4, error_message=$5,
 seen_count=$6, created_count=$7, updated_count=$8, price_changes=$9, rejected_count=$10
 WHERE id=$1 AND status='running' AND job_id=$11 AND job_lease_token=$12`;
export const TX3_RUN_CAS_D_SQL = `UPDATE market_ingestion_runs SET status=$2, complete=$3, finished_at=clock_timestamp(), error_code=$4, error_message=$5,
 seen_count=$6, created_count=$7, updated_count=$8, price_changes=$9, rejected_count=$10
 WHERE id=$1 AND status='running' AND job_id IS NULL`;
/** Releitura NV9 da TX3 (só leitura, sem lock; SA §3.3, errata D-H3-3). */
export const TX3_REREAD_SQL = 'SELECT status, error_code, job_lease_token FROM market_ingestion_runs WHERE id = $1';

/** Mensagem do upload `failed` (a de sempre: a da run, ou o texto padrão). */
export const UPLOAD_FAILED_DEFAULT_MESSAGE = 'coleta não concluída';

/** Códigos exclusivos da TX3 (conjunto fechado da SA §3.5; a mesma lista da guarda F-03). */
export function isTx3Outcome(status: unknown, errorCode: unknown): boolean {
  return status === 'succeeded'
    || (status === 'partial' && (errorCode === 'page_limit' || errorCode === 'rate_limited'))
    || (status === 'failed' && (errorCode === 'all_rejected' || errorCode === 'empty_response'));
}

export interface Tx3BodyInput extends Tx3Request {
  /** Posse do caminho J; `null` = caminho D. */
  readonly job: Tx1Job | null;
}

export async function tx3Body(tx: TxHandle, i: Tx3BodyInput): Promise<void> {
  const fence = i.job ? await tx.query(TX3_RUN_FENCE_J_SQL, [i.runId, i.job.id, i.job.token]) : await tx.query(TX3_RUN_FENCE_D_SQL, [i.runId]);
  if (!fence.rowCount) throw new RunFenceMissError();
  if (i.job && !(await tx.query(TX3_JOB_FENCE_SQL, [i.job.id, i.job.token])).rowCount) throw new LeaseLostError('token');
  if (i.upload) {
    const u = i.upload.ingested
      ? await tx.query(TX3_UPLOAD_INGESTED_SQL, [i.upload.id, i.runId])
      : await tx.query(TX3_UPLOAD_FAILED_SQL, [i.upload.id, i.runId, (i.errorMessage ?? UPLOAD_FAILED_DEFAULT_MESSAGE).slice(0, 500)]);
    if (u.rowCount !== 1) throw new Tx3CasError('upload', u.rowCount ?? 0);
    await tx.query(TX3_DELETE_ROWS_SQL, [i.upload.id]); // minimização: a linha bruta não é mantida depois de processada
  }
  if (i.absences) {
    const missed = (await tx.query(TX3_ABSENCES_SQL, [i.absences.sourceId, i.absences.startedAt])).rows;
    const gone = missed.filter((m) => Number(m.missed_runs) >= i.absences!.threshold).map((m) => String(m.id));
    if (gone.length) {
      await tx.query(TX3_NOT_SEEN_SQL, [gone]);
      await tx.query(TX3_NOT_SEEN_CHANGES_SQL,
        [gone, i.runId, JSON.stringify({ observedStatus: 'not_seen', reason: 'not_seen_in_complete_runs', threshold: i.absences.threshold })]);
    }
  }
  const c = i.counters;
  const set = [i.runId, i.status, i.complete, i.errorCode, i.errorMessage === null ? null : i.errorMessage.slice(0, 500),
    c.seen, c.created, c.updated, c.priceChanges, c.rejected];
  const r = i.job ? await tx.query(TX3_RUN_CAS_J_SQL, [...set, i.job.id, i.job.token]) : await tx.query(TX3_RUN_CAS_D_SQL, set);
  if (r.rowCount !== 1) throw new Tx3CasError('run', r.rowCount ?? 0);
  if (i.retry) await tx.query(ENQUEUE_JOB_SQL, enqueueJobParams(i.retry.type, i.retry.payload, { runAt: i.retry.runAt, dedupKey: i.retry.dedupKey }));
}
