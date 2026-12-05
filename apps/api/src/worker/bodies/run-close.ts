/**
 * Corpo da TX-F — fechamento da run por exceção, abort, `shutdown` ou `lease_lost` (SYSTEM_ARCHITECTURE §3.5; PR 4, H5), no
 * **módulo de corpos**: compartilhado pelo caminho J (unidade `txf`, `units/ingest.ts`) e pelo caminho D (`withTransaction`
 * de `db/pool.ts`, só em testes e scripts, `market-radar/ingestion.direct.ts`). Não importa `pg` nem `db/pool.js` e não abre,
 * confirma nem desfaz transação (S3).
 *
 * Ordem R → J (§3.5):
 * 1. `UPDATE` da run com CAS: `status='running'` e o par (`job_id`, `job_lease_token`) do dono (D: `job_id IS NULL`); grava
 *    `failed`, `finished_at`, o código (conjunto fechado da TX-F), a mensagem e os contadores. 0 linhas = a run já não é
 *    `running` deste dono: nada a fazer (retorno normal, sem escrita);
 * 2. caminho J, com 1 linha em (1): job `FOR KEY SHARE` com token e `status='running'` (sem prazo do lease, como a TX3);
 *    0 linhas → `LeaseLostError('token')`: ROLLBACK, nada escrito sem posse.
 * Nunca toca o upload nem as linhas brutas.
 */
import { LeaseLostError, type TxfCode, type TxfRequest } from '../../shared/ingest-port.js';
import type { Tx1Job } from './run-claim.js';
import type { TxHandle } from './run-orphans.js';

const SET_FAILED = `status='failed', finished_at=clock_timestamp(), error_code=$2, error_message=$3, seen_count=$4, created_count=$5,
       updated_count=$6, price_changes=$7, rejected_count=$8`;
export const TXF_RUN_CAS_J_SQL = `UPDATE market_ingestion_runs SET ${SET_FAILED}
 WHERE id=$1 AND status='running' AND job_id=$9 AND job_lease_token=$10`;
export const TXF_RUN_CAS_D_SQL = `UPDATE market_ingestion_runs SET ${SET_FAILED}
 WHERE id=$1 AND status='running' AND job_id IS NULL`;
export const TXF_JOB_FENCE_SQL = "SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR KEY SHARE";

/** Conjunto fechado da TX-F (§3.5, TO9). */
export const TXF_CODES: readonly TxfCode[] = Object.freeze(['error', 'unavailable', 'timeout', 'lease_lost', 'shutdown'] as const);
/** Limite da mensagem gravada (o mesmo do `fail()` legado). */
export const TXF_MESSAGE_MAX = 500;

export interface TxfBodyInput extends TxfRequest {
  /** Posse do caminho J; `null` = caminho D. */
  readonly job: Tx1Job | null;
}

/** TX-F: devolve as linhas afetadas pelo CAS (0 ou 1). Exceção = ROLLBACK por quem chama. */
export async function txfBody(tx: TxHandle, i: TxfBodyInput): Promise<0 | 1> {
  if (!TXF_CODES.includes(i.code)) throw new Error(`código fora do conjunto da TX-F: ${i.code}`);
  const c = i.counters;
  const set = [i.runId, i.code, i.message.slice(0, TXF_MESSAGE_MAX), c.seen, c.created, c.updated, c.priceChanges, c.rejected];
  const r = i.job ? await tx.query(TXF_RUN_CAS_J_SQL, [...set, i.job.id, i.job.token]) : await tx.query(TXF_RUN_CAS_D_SQL, set);
  if (!r.rowCount) return 0;
  if (i.job && !(await tx.query(TXF_JOB_FENCE_SQL, [i.job.id, i.job.token])).rowCount) throw new LeaseLostError('token');
  return 1;
}
