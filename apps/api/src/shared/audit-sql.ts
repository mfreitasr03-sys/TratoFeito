/**
 * SQL do registro de auditoria, compartilhado (S0.2 PR 4, H6; decisão D-H6-1, extração mecânica no precedente da
 * D-H3-2): usado por `audit()` (`shared/audit.ts`, em autocommit pelo `db/pool.ts`) e pelo corpo da unidade
 * `ingest_blocked_audit` (`worker/bodies/blocked-audit.ts`), que grava o mesmo registro dentro da transação da
 * unidade no caminho J (SA §3.4).
 *
 * Módulo puro: não importa `db/pool.ts` nem `pg` (o módulo de corpos não pode carregar o pool da aplicação; S3).
 */
export const AUDIT_EVENT_INSERT_SQL = `INSERT INTO audit_events (actor_id, store_id, action, entity_type, entity_id, data, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`;

export interface AuditEventInput {
  actorId?: string | null;
  storeId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  data?: Record<string, unknown>;
  ip?: string;
}

/** Parâmetros posicionais de `AUDIT_EVENT_INSERT_SQL` (mesma conversão de sempre: `data` em JSON, ausentes como nulos). */
export function auditEventParams(e: AuditEventInput): unknown[] {
  return [e.actorId ?? null, e.storeId ?? null, e.action, e.entityType ?? null, e.entityId ?? null, JSON.stringify(e.data ?? {}), e.ip ?? null];
}
