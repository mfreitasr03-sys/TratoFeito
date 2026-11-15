import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { notFound } from '../../shared/errors.js';
import { publicUser } from '../auth/auth.service.js';

export const profileSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  city: z.string().trim().max(80).nullable().optional(),
  state: z.string().trim().length(2).toUpperCase().nullable().optional(),
  preferredCategories: z.array(z.enum(['car', 'motorcycle'])).max(2).optional(),
  preferredBrands: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  priceMinCents: z.number().int().min(0).nullable().optional(),
  priceMaxCents: z.number().int().min(0).nullable().optional(),
});

export async function getMe(userId: string) {
  const u = await one<any>('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
  if (!u) throw notFound('Usuário não encontrado');
  const bp = await one<any>('SELECT * FROM buyer_profiles WHERE user_id = $1', [userId]);
  const memberships = await query<any>(
    `SELECT m.store_id, m.role, s.name, s.slug, s.logo_url, s.status
       FROM store_members m JOIN stores s ON s.id = m.store_id
      WHERE m.user_id = $1 AND m.status = 'active' ORDER BY s.name`, [userId]);
  return {
    user: publicUser(u),
    buyerProfile: {
      preferredCategories: bp?.preferred_categories ?? [],
      preferredBrands: bp?.preferred_brands ?? [],
      priceMinCents: bp?.price_min_cents ?? null,
      priceMaxCents: bp?.price_max_cents ?? null,
    },
    // Ambientes disponíveis para a mesma conta: sempre Comprador; Lojista se houver vínculo; Admin se for da plataforma.
    environments: {
      buyer: true,
      seller: memberships.length > 0,
      admin: u.is_platform_admin as boolean,
    },
    stores: memberships.map((m) => ({ id: m.store_id, name: m.name, slug: m.slug, logoUrl: m.logo_url, role: m.role, status: m.status })),
  };
}

export async function updateMe(userId: string, input: z.infer<typeof profileSchema>) {
  const f: Record<string, unknown> = { name: input.name, phone: input.phone, city: input.city, state: input.state };
  const sets: string[] = [];
  const params: unknown[] = [userId];
  for (const [col, val] of Object.entries(f)) {
    if (val === undefined) continue;
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  }
  if (sets.length) await query(`UPDATE users SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);

  const bp: Record<string, unknown> = {
    preferred_categories: input.preferredCategories, preferred_brands: input.preferredBrands,
    price_min_cents: input.priceMinCents, price_max_cents: input.priceMaxCents,
  };
  const bsets: string[] = [];
  const bparams: unknown[] = [userId];
  for (const [col, val] of Object.entries(bp)) {
    if (val === undefined) continue;
    bparams.push(val);
    bsets.push(`${col} = $${bparams.length}`);
  }
  if (bsets.length) {
    await query(
      `INSERT INTO buyer_profiles (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, [userId]);
    await query(`UPDATE buyer_profiles SET ${bsets.join(', ')}, updated_at = now() WHERE user_id = $1`, bparams);
  }
  return getMe(userId);
}

export async function setAvatar(userId: string, url: string) {
  await query('UPDATE users SET avatar_url = $2, updated_at = now() WHERE id = $1', [userId, url]);
}

/** LGPD: exportação dos dados pessoais do titular. */
export async function exportData(userId: string) {
  const me = await getMe(userId);
  const [favorites, history, follows, conversations, leads] = await Promise.all([
    query('SELECT vehicle_id, created_at FROM favorites WHERE user_id = $1', [userId]),
    query('SELECT type, vehicle_id, store_id, data, created_at FROM interest_events WHERE user_id = $1 ORDER BY created_at DESC', [userId]),
    query('SELECT store_id, share_profile, created_at FROM store_follows WHERE user_id = $1', [userId]),
    query(`SELECT c.id, c.store_id, c.vehicle_id, c.created_at,
             (SELECT json_agg(json_build_object('side', m.sender_side, 'body', m.body, 'at', m.created_at) ORDER BY m.created_at)
                FROM messages m WHERE m.conversation_id = c.id) AS messages
             FROM conversations c WHERE c.buyer_id = $1`, [userId]),
    query('SELECT store_id, vehicle_id, source, stage, created_at FROM leads WHERE buyer_id = $1', [userId]),
  ]);
  return { exportedAt: new Date().toISOString(), ...me, favorites, history, follows, conversations, leads };
}

/** LGPD: anonimização da conta (preserva integridade histórica de leads e vendas). */
export async function deleteAccount(userId: string, ip?: string) {
  const owns = await one(`SELECT 1 FROM store_members WHERE user_id = $1 AND role = 'owner' AND status = 'active' LIMIT 1`, [userId]);
  if (owns) return { ok: false as const, reason: 'Você é proprietário de uma loja. Transfira a propriedade antes de excluir a conta.' };
  await query(
    `UPDATE users SET deleted_at = now(), status = 'blocked', name = 'Usuário removido',
       email = 'removido+' || id || '@anon.invalid', phone = NULL, avatar_url = NULL, city = NULL, state = NULL, updated_at = now()
      WHERE id = $1`, [userId]);
  await query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
  await query(`UPDATE leads SET name = 'Usuário removido', phone = NULL, email = NULL WHERE buyer_id = $1`, [userId]);
  await audit({ actorId: userId, action: 'user.delete_account', entityType: 'user', entityId: userId, ip });
  return { ok: true as const };
}

export async function listNotifications(userId: string) {
  const rows = await query<any>('SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 60', [userId]);
  return rows.map((n) => ({ id: n.id, type: n.type, title: n.title, body: n.body, data: n.data, storeId: n.store_id, readAt: n.read_at, createdAt: n.created_at }));
}

export async function markNotificationsRead(userId: string, ids?: string[]) {
  if (ids?.length) await query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL', [userId, ids]);
  else await query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [userId]);
}

export async function summary(userId: string) {
  const n = await one<any>(
    `SELECT
       (SELECT count(*)::int FROM notifications WHERE user_id = $1 AND read_at IS NULL) AS notifications,
       (SELECT count(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id
         WHERE c.buyer_id = $1 AND m.sender_side = 'store' AND m.read_at IS NULL) AS messages,
       (SELECT count(*)::int FROM favorites WHERE user_id = $1) AS favorites`, [userId]);
  return { unreadNotifications: n.notifications, unreadMessages: n.messages, favorites: n.favorites };
}
