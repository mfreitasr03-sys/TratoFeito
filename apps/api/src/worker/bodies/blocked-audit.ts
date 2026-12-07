/**
 * Corpo da auditoria de bloqueio da fonte — unidade `ingest_blocked_audit` (SYSTEM_ARCHITECTURE §3.4; PR 4, H6), no
 * **módulo de corpos**: compartilhado pelo caminho J (unidade `ingest_blocked_audit`, `units/ingest.ts`) e pelo
 * caminho D (`audit()` de `shared/audit.ts`, em autocommit pelo `db/pool.ts`, sobre o mesmo SQL de
 * `shared/audit-sql.ts`, D-H6-1). Não importa `pg` nem `db/pool.js` e não abre, confirma nem desfaz transação (S3).
 *
 * É o registro de `market.ingest_blocked`, gravado **antes de qualquer run**, quando a fonte não é executável
 * (desabilitada, termos não aprovados ou sem permissão de armazenamento). Uma única instrução: o `INSERT` em
 * `audit_events` de sempre.
 */
import { AUDIT_EVENT_INSERT_SQL, auditEventParams, type AuditEventInput } from '../../shared/audit-sql.js';
import type { TxHandle } from './run-orphans.js';

/** Auditoria do bloqueio: grava o registro e devolve as linhas afetadas (1). Exceção = ROLLBACK de quem chama. */
export async function blockedAuditBody(tx: TxHandle, e: AuditEventInput): Promise<number> {
  const r = await tx.query(AUDIT_EVENT_INSERT_SQL, auditEventParams(e));
  return r.rowCount ?? 0;
}
