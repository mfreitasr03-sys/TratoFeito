/**
 * Corpo da TX1 (SYSTEM_ARCHITECTURE §3.1; guarda F-03 da §5.4), no **módulo de corpos** (§3.4, "Corpos compartilhados e
 * `TxHandle`"): compartilhado pelo caminho J (unidade `tx1`, `units/ingest.ts`) e pelo caminho D (`withTransaction` de
 * `db/pool.ts`, só em testes e scripts). Como o corpo da §8, não importa `pg` nem `db/pool.js` e não abre, confirma nem
 * desfaz transação (S3): retorno normal = COMMIT de quem chama; exceção = ROLLBACK de quem chama.
 *
 * Ordem fixa (locks em linhas existentes S → R → J → U; `INSERT` da run depois de U, §2):
 * 1. S: `market_sources FOR NO KEY UPDATE`;
 * 2. feed de arquivo: corpo da §8 restrito à fonte (R `FOR UPDATE`, com espera), DENTRO da TX1;
 * 3. run `running` na fonte → 409 (ROLLBACK; desfaz também a limpeza do passo 2, como hoje);
 * 4. caminho J: fence do token (`FOR KEY SHARE`) e prazo do lease (`clock_timestamp()`) → `LeaseLostError`;
 * 5. guarda F-03 (só fonte não arquivo e caminho J), sem lock: run confirmada do job → retorno normal sem escrita;
 * 6. feed de arquivo: upload `ready` `FOR UPDATE` (U); 0 linhas → retorno normal sem run (a limpeza confirma; TO5);
 * 7. marca d'água, `regressive`, `prior_reference` (feed de arquivo, como na S0.1);
 * 8. `INSERT` da run com `job_id`/`job_lease_token` (J: os dois não nulos; D: os dois nulos; TO6);
 * 9. feed de arquivo: vínculo `run_id` no upload.
 *
 * Nenhuma escrita além da limpeza do passo 2 precede a conferência do upload (passo 6; TO5). Na fonte não arquivo, a
 * TX1 não escreve nada antes do `INSERT` (a limpeza é da TX0). `started_at` vem do `DEFAULT now()` da tabela (critério
 * 13 da F-03): o `INSERT` não envia hora do worker.
 */
import { LeaseLostError, RunConflictError, SourceMissingError, type Tx1Request, type Tx1Result } from '../../shared/ingest-port.js';
import { releaseOrphanRunsForSource, type TxHandle } from './run-orphans.js';

/** S (§2): mesmo bloqueio do upload (`partner-feed.service.ts`), `NO KEY UPDATE` para não conflitar com `FOR KEY SHARE` das FKs. */
export const LOCK_SOURCE_SQL = 'SELECT id FROM market_sources WHERE id = $1 FOR NO KEY UPDATE';
export const RUNNING_RUN_SQL = "SELECT 1 FROM market_ingestion_runs WHERE source_id = $1 AND status = 'running'";
export const JOB_FENCE_TOKEN_SQL = "SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR KEY SHARE";
export const JOB_FENCE_DEADLINE_SQL = 'SELECT 1 FROM jobs WHERE id=$1 AND lease_expires_at > clock_timestamp()';
/** Guarda F-03 (§5.4): conjunto fechado da §5.3; nunca `status <> 'running'`. */
export const F03_GUARD_SQL = `SELECT 1 FROM market_ingestion_runs r
 WHERE r.job_id = $1
   AND (   r.status = 'succeeded'
        OR (r.status = 'partial' AND r.error_code IN ('page_limit','rate_limited'))
        OR (r.status = 'failed'  AND r.error_code IN ('all_rejected','empty_response')))
 LIMIT 1`;
export const UPLOAD_CLAIM_SQL = "SELECT as_of::text AS as_of FROM market_feed_uploads WHERE id = $1 AND source_id = $2 AND status = 'ready' FOR UPDATE";
/** Marca d'água de sucesso (S0.1): maior referência declarada por execução integralmente bem-sucedida. */
export const FEED_WATERMARK_SQL = "SELECT max(source_as_of)::text AS w FROM market_ingestion_runs WHERE source_id = $1 AND status = 'succeeded'";
export const INSERT_RUN_SQL = `INSERT INTO market_ingestion_runs (source_id, source_as_of, feed_upload_id, job_id, job_lease_token)
 VALUES ($1, $2::date, $3, $4, $5) RETURNING id, started_at`;
export const LINK_UPLOAD_SQL = 'UPDATE market_feed_uploads SET run_id = $2, regressive = $3, prior_reference = $4::date WHERE id = $1';

/** Regressivo = referência declarada MENOR que a marca d'água. Sem referência ou sem marca: nunca. (AAAA-MM-DD compara como texto.) */
export const isRegressive = (asOf: string | null, watermark: string | null) => asOf !== null && watermark !== null && asOf < watermark;

/** Posse do caminho J; `null` = caminho D (sem job). */
export interface Tx1Job {
  readonly id: string;
  readonly token: string;
}

export interface Tx1BodyInput extends Tx1Request {
  readonly job: Tx1Job | null;
  /** G, a graça da regra (a) da §8 (só usada no feed de arquivo, em que o corpo da §8 roda dentro da TX1). */
  readonly orphanGraceSeconds: number;
}

export async function tx1Body(tx: TxHandle, i: Tx1BodyInput): Promise<Tx1Result> {
  const fileFeed = i.uploadId !== null;
  if (!(await tx.query(LOCK_SOURCE_SQL, [i.sourceId])).rowCount) throw new SourceMissingError();
  if (fileFeed) await releaseOrphanRunsForSource(tx, i.sourceId, i.orphanGraceSeconds);
  if ((await tx.query(RUNNING_RUN_SQL, [i.sourceId])).rowCount) throw new RunConflictError();
  if (i.job) {
    if (!(await tx.query(JOB_FENCE_TOKEN_SQL, [i.job.id, i.job.token])).rowCount) throw new LeaseLostError('token');
    if (!(await tx.query(JOB_FENCE_DEADLINE_SQL, [i.job.id])).rowCount) throw new LeaseLostError('deadline');
    if (!fileFeed && (await tx.query(F03_GUARD_SQL, [i.job.id])).rowCount) return { kind: 'already_confirmed' };
  }
  let asOf: string | null = null;
  let regressive = false;
  let priorReference: string | null = null;
  if (fileFeed) {
    const up = (await tx.query(UPLOAD_CLAIM_SQL, [i.uploadId, i.sourceId])).rows[0];
    if (!up) return { kind: 'upload_not_claimable' };
    asOf = (up.as_of as string | null) ?? null;
    const watermark = ((await tx.query(FEED_WATERMARK_SQL, [i.sourceId])).rows[0]?.w as string | null) ?? null;
    regressive = isRegressive(asOf, watermark);
    priorReference = asOf === null ? null : watermark;
  }
  let row: Record<string, unknown>;
  try {
    row = (await tx.query(INSERT_RUN_SQL, [i.sourceId, asOf, i.uploadId, i.job?.id ?? null, i.job?.token ?? null])).rows[0];
  } catch (e) {
    if ((e as { code?: unknown }).code === '23505') throw new RunConflictError();
    throw e;
  }
  const run = { id: String(row.id), started_at: row.started_at as Date };
  if (fileFeed) await tx.query(LINK_UPLOAD_SQL, [i.uploadId, run.id, regressive, priorReference]);
  return { kind: 'created', run, asOf, regressive, priorReference };
}
