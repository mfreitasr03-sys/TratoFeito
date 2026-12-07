import { query, type Queryable, pool } from '../db/pool.js';
import { AUDIT_EVENT_INSERT_SQL, auditEventParams, type AuditEventInput } from './audit-sql.js';

export type AuditInput = AuditEventInput;

/** Registra operação sensível (login, mudança de preço, papéis, moderação...). */
export async function audit(e: AuditInput, db: Queryable = pool) {
  await query(AUDIT_EVENT_INSERT_SQL, auditEventParams(e), db);
}
