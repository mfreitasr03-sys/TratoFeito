/**
 * Corpo da seção 8 da SYSTEM_ARCHITECTURE (liberação de runs órfãs e limpeza legada), no **módulo de corpos**
 * (SA §3.4, "Corpos compartilhados e `TxHandle`", v3.6.19, V3618-04). Não é módulo do protocolo: não importa `pg` nem
 * `db/pool.js`, não conecta e não envia `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` nem `SET` (S3, estendida aos corpos).
 * Cada execução pertence a uma única transação de quem chama: no caminho J, o `UnitTx` da unidade `orphan_release`
 * (PR 3) e, no PR 4, o da TX0/TX1; no caminho D, o `PoolClient` do `withTransaction`.
 *
 * Duas regras, mutuamente exclusivas pelo `job_id`, na mesma transação:
 * - (a) caminho J: run com `job_id` cujo dono não tem mais a posse (token, `running` e lease dentro da graça), com
 *   qualquer idade → `failed`/`lease_lost`. **Inerte até o PR 4**, que passa a preencher `job_id`/`job_lease_token`;
 * - (b) caminho D (legado): **exclusivamente** runs sem job, com mais de 60 min → `failed`/`stale` (regra atual).
 *
 * Duas variantes do `SELECT` que trava as runs: a da manutenção (PR 3; `FOR UPDATE SKIP LOCKED` sobre todas as fontes,
 * nunca espera) e a por fonte (PR 4, H2; TX0 e TX1 de feed de arquivo: `source_id=$src` e `FOR UPDATE` **com espera**,
 * limitada por LT só no caminho J). As duas regras são as mesmas instruções nas duas variantes.
 */
import type { OrphanRunsResult } from '../../shared/ingest-port.js';

export type { OrphanRunsResult };

/** Interface mínima de transação recebida pelos corpos: só `query`. O `UnitTx` e o `PoolClient` a satisfazem. */
export interface TxHandle {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

export const ORPHAN_RUNS_SELECT_SKIP_SQL = "SELECT id FROM market_ingestion_runs WHERE status='running' FOR UPDATE SKIP LOCKED";

export const ORPHAN_RUNS_RULE_A_SQL = `UPDATE market_ingestion_runs r SET status='failed', finished_at=clock_timestamp(), error_code='lease_lost',
       error_message='coleta interrompida: posse perdida'
 WHERE r.id = ANY($1::uuid[]) AND r.status='running' AND r.job_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id=r.job_id AND j.lease_token=r.job_lease_token AND j.status='running'
                     AND j.lease_expires_at > clock_timestamp() - make_interval(secs=>$2))`;

export const ORPHAN_RUNS_RULE_B_SQL = `UPDATE market_ingestion_runs r SET status='failed', finished_at=clock_timestamp(), error_code='stale',
       error_message='coleta interrompida'
 WHERE r.id = ANY($1::uuid[]) AND r.status='running' AND r.job_id IS NULL
   AND r.started_at < clock_timestamp() - interval '60 minutes'`;

/** Variante por fonte (TX0; TX1 de feed de arquivo): `FOR UPDATE` com espera, sem `SKIP LOCKED` (SA §8). */
export const ORPHAN_RUNS_SELECT_SOURCE_SQL = "SELECT id FROM market_ingestion_runs WHERE status='running' AND source_id=$1 FOR UPDATE";

async function applyRules(tx: TxHandle, ids: string[], graceSeconds: number): Promise<OrphanRunsResult> {
  if (!ids.length) return { locked: 0, leaseLost: 0, stale: 0 };
  const a = await tx.query(ORPHAN_RUNS_RULE_A_SQL, [ids, graceSeconds]);
  const b = await tx.query(ORPHAN_RUNS_RULE_B_SQL, [ids]);
  return { locked: ids.length, leaseLost: a.rowCount ?? 0, stale: b.rowCount ?? 0 };
}

/** Variante da manutenção: todas as fontes, `SKIP LOCKED`. `graceSeconds` = G (a graça da regra (a)). */
export async function releaseOrphanRunsSkipLocked(tx: TxHandle, graceSeconds: number): Promise<OrphanRunsResult> {
  return applyRules(tx, (await tx.query(ORPHAN_RUNS_SELECT_SKIP_SQL)).rows.map((r) => String(r.id)), graceSeconds);
}

/** Variante por fonte, com espera: as regras (a) e (b) restritas a `sourceId` (TX0; TX1 de feed de arquivo). */
export async function releaseOrphanRunsForSource(tx: TxHandle, sourceId: string, graceSeconds: number): Promise<OrphanRunsResult> {
  return applyRules(tx, (await tx.query(ORPHAN_RUNS_SELECT_SOURCE_SQL, [sourceId])).rows.map((r) => String(r.id)), graceSeconds);
}
