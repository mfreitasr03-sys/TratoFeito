import { query, type Queryable, pool } from '../db/pool.js';

export interface NotifyInput {
  userId: string;
  storeId?: string | null;
  type: string;
  title: string;
  body?: string;
  data?: Record<string, unknown>;
}

/**
 * Notificação in-app (persistida). O push/e-mail pode ser plugado aqui depois
 * sem alterar os módulos de negócio.
 */
export async function notify(n: NotifyInput, db: Queryable = pool) {
  await query(
    `INSERT INTO notifications (user_id, store_id, type, title, body, data) VALUES ($1,$2,$3,$4,$5,$6)`,
    [n.userId, n.storeId ?? null, n.type, n.title, n.body ?? null, JSON.stringify(n.data ?? {})],
    db,
  );
}

/** Notifica todos os membros ativos de uma loja (ou apenas os de papel elevado). */
export async function notifyStore(
  storeId: string,
  n: Omit<NotifyInput, 'userId' | 'storeId'>,
  opts: { onlyUserIds?: string[] } = {},
  db: Queryable = pool,
) {
  const members = await query<{ user_id: string }>(
    `SELECT user_id FROM store_members WHERE store_id = $1 AND status = 'active'`,
    [storeId],
    db,
  );
  for (const m of members) {
    if (opts.onlyUserIds && !opts.onlyUserIds.includes(m.user_id)) continue;
    await notify({ ...n, userId: m.user_id, storeId }, db);
  }
}
