import { z } from 'zod';
import { ai } from '../../ai/index.js';
import type { ChatMessage, VehicleFacts } from '../../ai/provider.js';
import { one, query, type Queryable } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, forbidden, notFound } from '../../shared/errors.js';
import type { StoreRole } from '../../shared/http.js';
import { notify, notifyStore } from '../../shared/notifications.js';
import { publishToUsers } from '../../realtime/hub.js';

export type Viewer =
  | { kind: 'buyer'; userId: string }
  | { kind: 'store'; storeId: string; userId: string; role: StoreRole };

export const messageSchema = z.object({ body: z.string().trim().min(1, 'Mensagem vazia').max(2000) });

const mapMessage = (m: any) => ({
  id: m.id, conversationId: m.conversation_id, side: m.sender_side, senderId: m.sender_id,
  senderName: m.sender_name, body: m.body, readAt: m.read_at, createdAt: m.created_at,
});

export async function ensureConversation(
  a: { storeId: string; buyerId: string; vehicleId: string | null; leadId?: string | null },
  db?: Queryable,
) {
  const found = await one<any>(
    `SELECT * FROM conversations WHERE store_id = $1 AND buyer_id = $2 AND vehicle_id IS NOT DISTINCT FROM $3`,
    [a.storeId, a.buyerId, a.vehicleId], db);
  if (found) {
    if (a.leadId && !found.lead_id) await query('UPDATE conversations SET lead_id = $2 WHERE id = $1', [found.id, a.leadId], db);
    if (found.status === 'closed') await query(`UPDATE conversations SET status = 'open' WHERE id = $1`, [found.id], db);
    return found;
  }
  const lead = a.leadId ? await one<any>('SELECT assigned_to FROM leads WHERE id = $1', [a.leadId], db) : null;
  return one<any>(
    `INSERT INTO conversations (store_id, buyer_id, vehicle_id, lead_id, assigned_to) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [a.storeId, a.buyerId, a.vehicleId, a.leadId ?? null, lead?.assigned_to ?? null], db);
}

const CONV_SELECT = `
  c.id, c.store_id, c.buyer_id, c.vehicle_id, c.lead_id, c.assigned_to, c.status, c.last_message_at,
  s.name AS store_name, s.logo_url AS store_logo, b.name AS buyer_name, b.avatar_url AS buyer_avatar,
  au.name AS assignee_name, l.stage AS lead_stage,
  v.brand, v.model, v.version, v.model_year, v.price_cents, v.status AS vehicle_status,
  (SELECT url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.position LIMIT 1) AS cover_url,
  (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_body`;
const CONV_FROM = `FROM conversations c JOIN stores s ON s.id = c.store_id JOIN users b ON b.id = c.buyer_id
  LEFT JOIN users au ON au.id = c.assigned_to LEFT JOIN leads l ON l.id = c.lead_id LEFT JOIN vehicles v ON v.id = c.vehicle_id`;

const mapConv = (r: any, unread: number) => ({
  id: r.id, status: r.status, lastMessageAt: r.last_message_at, lastBody: r.last_body, unread,
  store: { id: r.store_id, name: r.store_name, logoUrl: r.store_logo },
  buyer: { id: r.buyer_id, name: r.buyer_name, avatarUrl: r.buyer_avatar },
  assignedTo: r.assigned_to, assigneeName: r.assignee_name, leadId: r.lead_id, leadStage: r.lead_stage,
  vehicle: r.vehicle_id && r.brand ? {
    id: r.vehicle_id, title: `${r.brand} ${r.model}${r.version ? ' ' + r.version : ''} ${r.model_year}`,
    priceCents: r.price_cents, status: r.vehicle_status, coverUrl: r.cover_url,
  } : null,
});

export async function listConversations(viewer: Viewer) {
  const params: unknown[] = [];
  let where: string;
  let unreadSide: 'store' | 'buyer';
  if (viewer.kind === 'buyer') {
    params.push(viewer.userId); where = 'c.buyer_id = $1'; unreadSide = 'store';
  } else {
    params.push(viewer.storeId); where = 'c.store_id = $1'; unreadSide = 'buyer';
    if (viewer.role === 'seller') { params.push(viewer.userId); where += ` AND (c.assigned_to = $2 OR c.assigned_to IS NULL)`; }
  }
  const rows = await query<any>(
    `SELECT ${CONV_SELECT},
       (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id AND m.sender_side = '${unreadSide}' AND m.read_at IS NULL) AS unread
     ${CONV_FROM} WHERE ${where} ORDER BY c.last_message_at DESC LIMIT 200`, params);
  return rows.map((r) => mapConv(r, r.unread));
}

/** Carrega a conversa garantindo que o visitante tem direito a ela (isolamento entre lojas/compradores). */
async function load(id: string, viewer: Viewer) {
  const c = await one<any>('SELECT * FROM conversations WHERE id = $1', [id]).catch((e) => { if (e?.code === '22P02') return null; throw e; });
  if (!c) throw notFound('Conversa não encontrada');
  if (viewer.kind === 'buyer') {
    if (c.buyer_id !== viewer.userId) throw notFound('Conversa não encontrada');
  } else {
    if (c.store_id !== viewer.storeId) throw notFound('Conversa não encontrada');
    if (viewer.role === 'seller' && c.assigned_to && c.assigned_to !== viewer.userId) throw forbidden('Esta conversa está com outro vendedor');
  }
  return c;
}

export async function getConversation(id: string, viewer: Viewer) {
  const c = await load(id, viewer);
  const r = await one<any>(`SELECT ${CONV_SELECT} ${CONV_FROM} WHERE c.id = $1`, [c.id]);
  const msgs = await query<any>(
    `SELECT m.*, u.name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = $1 ORDER BY m.created_at LIMIT 500`, [c.id]);
  // Marca como lidas as mensagens do outro lado.
  const other = viewer.kind === 'buyer' ? 'store' : 'buyer';
  const read = await query<{ id: string }>(
    `UPDATE messages SET read_at = now() WHERE conversation_id = $1 AND sender_side = $2 AND read_at IS NULL RETURNING id`, [c.id, other]);
  if (read.length) {
    const notifyIds = viewer.kind === 'buyer' ? await storeUserIds(c.store_id) : [c.buyer_id];
    publishToUsers(notifyIds, 'read', { conversationId: c.id });
  }
  return { conversation: mapConv(r, 0), messages: msgs.map(mapMessage) };
}

async function storeUserIds(storeId: string): Promise<string[]> {
  return (await query<{ user_id: string }>(`SELECT user_id FROM store_members WHERE store_id = $1 AND status = 'active'`, [storeId])).map((m) => m.user_id);
}

export async function postMessage(conversationId: string, viewer: Viewer, bodyRaw: string) {
  const { body } = messageSchema.parse({ body: bodyRaw });
  const c = await load(conversationId, viewer);
  if (c.status === 'closed' && viewer.kind === 'buyer') await query(`UPDATE conversations SET status = 'open' WHERE id = $1`, [c.id]);
  const side = viewer.kind === 'buyer' ? 'buyer' : 'store';
  const m = await one<any>(
    `INSERT INTO messages (conversation_id, sender_id, sender_side, body) VALUES ($1,$2,$3,$4) RETURNING *`,
    [c.id, viewer.userId, side, body]);
  await query('UPDATE conversations SET last_message_at = now() WHERE id = $1', [c.id]);
  const sender = await one<any>('SELECT name FROM users WHERE id = $1', [viewer.userId]);
  const veh = c.vehicle_id ? await one<any>('SELECT brand, model FROM vehicles WHERE id = $1', [c.vehicle_id]) : null;
  const subject = veh ? `${veh.brand} ${veh.model}` : 'sua conversa';

  if (viewer.kind === 'store') {
    // Primeira resposta humana: assume a conversa/lead se estiverem sem responsável e marca o tempo de resposta.
    await query('UPDATE conversations SET assigned_to = COALESCE(assigned_to, $2) WHERE id = $1', [c.id, viewer.userId]);
    if (c.lead_id) {
      await query('UPDATE leads SET first_response_at = COALESCE(first_response_at, now()), assigned_to = COALESCE(assigned_to, $2), updated_at = now() WHERE id = $1', [c.lead_id, viewer.userId]);
      await query(`INSERT INTO lead_activities (lead_id, store_id, actor_id, type, content) VALUES ($1,$2,$3,'message',$4)`, [c.lead_id, c.store_id, viewer.userId, body.slice(0, 200)]);
    }
    await notify({ userId: c.buyer_id, type: 'new_message', title: 'Nova mensagem da loja', body: `${sender?.name}: ${body.slice(0, 120)}`, data: { conversationId: c.id } });
    publishToUsers([c.buyer_id], 'message', { conversationId: c.id });
    publishToUsers(await storeUserIds(c.store_id), 'message', { conversationId: c.id });
  } else {
    const target = c.assigned_to ? [c.assigned_to] : undefined;
    await notifyStore(c.store_id, { type: 'new_message', title: 'Nova mensagem de comprador', body: `${sender?.name} (${subject}): ${body.slice(0, 120)}`, data: { conversationId: c.id, leadId: c.lead_id } }, target ? { onlyUserIds: target } : {});
    publishToUsers(await storeUserIds(c.store_id), 'message', { conversationId: c.id });
    publishToUsers([c.buyer_id], 'message', { conversationId: c.id });
  }
  return mapMessage({ ...m, sender_name: sender?.name });
}

/** Vendedor assume o atendimento (ou gerente repassa a outro membro). Mantém lead e conversa sincronizados. */
export async function assign(conversationId: string, viewer: Extract<Viewer, { kind: 'store' }>, userId: string | null) {
  const c = await load(conversationId, viewer);
  if (viewer.role === 'seller' && userId !== viewer.userId) throw forbidden('Vendedores só podem assumir conversas para si');
  if (userId) {
    const m = await one(`SELECT 1 FROM store_members WHERE store_id = $1 AND user_id = $2 AND status = 'active'`, [viewer.storeId, userId]);
    if (!m) throw badRequest('Usuário não pertence à equipe desta loja');
  }
  await query('UPDATE conversations SET assigned_to = $2 WHERE id = $1', [c.id, userId]);
  if (c.lead_id) {
    await query('UPDATE leads SET assigned_to = $2, updated_at = now() WHERE id = $1', [c.lead_id, userId]);
    await query(`INSERT INTO lead_activities (lead_id, store_id, actor_id, type, data) VALUES ($1,$2,$3,'assignment',$4)`,
      [c.lead_id, c.store_id, viewer.userId, JSON.stringify({ from: c.assigned_to, to: userId })]);
  }
  await audit({ actorId: viewer.userId, storeId: viewer.storeId, action: 'conversation.assign', entityType: 'conversation', entityId: c.id, data: { to: userId } });
  publishToUsers(await storeUserIds(viewer.storeId), 'conversation', { conversationId: c.id });
}

export async function setStatus(conversationId: string, viewer: Extract<Viewer, { kind: 'store' }>, status: 'open' | 'closed') {
  const c = await load(conversationId, viewer);
  await query('UPDATE conversations SET status = $2 WHERE id = $1', [c.id, status]);
}

/**
 * Assistência de IA ao vendedor: resumo, intenção, objeções, próximos passos e rascunhos de resposta.
 * Apenas SUGERE — nenhuma mensagem é enviada ao comprador sem o vendedor revisar e enviar.
 */
export async function aiAssist(conversationId: string, viewer: Extract<Viewer, { kind: 'store' }>) {
  const c = await load(conversationId, viewer);
  const rows = await query<any>('SELECT sender_side AS side, body, created_at AS "createdAt" FROM messages WHERE conversation_id = $1 ORDER BY created_at', [c.id]);
  const messages: ChatMessage[] = rows;
  let vehicle: VehicleFacts | null = null;
  if (c.vehicle_id) {
    const v = await one<any>('SELECT * FROM vehicles WHERE id = $1', [c.vehicle_id]);
    if (v) vehicle = {
      id: v.id, category: v.category, brand: v.brand, model: v.model, version: v.version, manufactureYear: v.manufacture_year,
      modelYear: v.model_year, mileage: v.mileage, fuel: v.fuel, transmission: v.transmission, engine: v.engine, color: v.color,
      priceCents: v.price_cents, features: v.features ?? [], city: v.city, state: v.state,
    };
  }
  const [analysis, suggestions] = await Promise.all([ai.analyzeConversation(messages, vehicle), ai.suggestReplies(messages, vehicle)]);
  return { analysis, suggestions, provider: ai.name, autoSend: false };
}
