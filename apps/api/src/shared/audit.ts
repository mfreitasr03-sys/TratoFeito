import { query, type Queryable, pool } from '../db/pool.js';

export interface AuditInput {
  actorId?: string | null;
  storeId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  data?: Record<string, unknown>;
  ip?: string;
}

/** Registra operação sensível (login, mudança de preço, papéis, moderação...). */
export async function audit(e: AuditInput, db: Queryable = pool) {
  await query(
    `INSERT INTO audit_events (actor_id, store_id, action, entity_type, entity_id, data, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.actorId ?? null, e.storeId ?? null, e.action, e.entityType ?? null, e.entityId ?? null, JSON.stringify(e.data ?? {}), e.ip ?? null],
    db,
  );
}
