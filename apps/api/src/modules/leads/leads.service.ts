import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, forbidden, notFound } from '../../shared/errors.js';
import type { StoreRole } from '../../shared/http.js';
import { notify, notifyStore } from '../../shared/notifications.js';
import { ai } from '../../ai/index.js';
import { changeStatus } from '../vehicles/vehicles.service.js';

export const STAGES = ['new', 'first_contact', 'in_service', 'negotiation', 'proposal_sent', 'won', 'lost'] as const;
export type Stage = (typeof STAGES)[number];
export const SOURCES = ['feed', 'search', 'favorites', 'contact_request', 'chat', 'share', 'manual'] as const;

export interface Actor { id: string; role: StoreRole }

export const manualLeadSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(30).optional(),
  email: z.string().email().optional(),
  vehicleId: z.string().uuid().optional(),
});

export const moveSchema = z.object({
  stage: z.enum(STAGES),
  lostReason: z.string().trim().min(3).max(300).optional(),
  markVehicleSold: z.boolean().optional(),
});

export const activitySchema = z.object({
  type: z.enum(['note', 'call', 'followup']),
  content: z.string().trim().min(1).max(2000),
  scheduledFor: z.coerce.date().optional(),
});

const SELECT = `
  l.*, v.brand, v.model, v.version, v.model_year, v.price_cents, v.status AS vehicle_status,
  (SELECT url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.position LIMIT 1) AS cover_url,
  au.name AS assignee_name,
  (SELECT count(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE c.lead_id = l.id AND m.sender_side = 'buyer' AND m.read_at IS NULL) AS unread_messages`;
const FROM = `FROM leads l LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN users au ON au.id = l.assigned_to`;

export function mapLead(l: any) {
  return {
    id: l.id,
    name: l.name,
    phone: l.phone,
    email: l.email,
    source: l.source,
    stage: l.stage as Stage,
    lostReason: l.lost_reason,
    assignedTo: l.assigned_to,
    assigneeName: l.assignee_name,
    nextFollowupAt: l.next_followup_at,
    firstResponseAt: l.first_response_at,
    createdAt: l.created_at,
    stageChangedAt: l.stage_changed_at,
    closedAt: l.closed_at,
    unreadMessages: l.unread_messages ?? 0,
    vehicle: l.vehicle_id
      ? {
          id: l.vehicle_id,
          title: `${l.brand} ${l.model}${l.version ? ' ' + l.version : ''} ${l.model_year}`,
          priceCents: l.price_cents,
          status: l.vehicle_status,
          coverUrl: l.cover_url,
        }
      : null,
  };
}

/** Vendedores enxergam apenas leads seus ou ainda sem responsável; gerente/proprietário veem tudo. */
function visibility(actor: Actor, params: unknown[]): string {
  if (actor.role !== 'seller') return '';
  params.push(actor.id);
  return ` AND (l.assigned_to = $${params.length} OR l.assigned_to IS NULL)`;
}

async function owned(storeId: string, id: string, actor: Actor) {
  const l = await one<any>('SELECT * FROM leads WHERE id = $1 AND store_id = $2', [id, storeId]);
  if (!l) throw notFound('Lead não encontrado');
  if (actor.role === 'seller' && l.assigned_to && l.assigned_to !== actor.id) throw forbidden('Este lead está com outro vendedor');
  return l;
}

async function activity(
  leadId: string, storeId: string, actorId: string | null, type: string,
  content: string | null, data: object = {}, scheduledFor: Date | null = null, db?: Queryable,
) {
  await query(
    `INSERT INTO lead_activities (lead_id, store_id, actor_id, type, content, data, scheduled_for)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`, [leadId, storeId, actorId, type, content, JSON.stringify(data), scheduledFor], db);
}

export async function list(storeId: string, actor: Actor, f: { stage?: string; assignedTo?: string; source?: string; vehicleId?: string; q?: string; from?: string; to?: string }) {
  const params: unknown[] = [storeId];
  let where = 'l.store_id = $1';
  const add = (sql: string, v: unknown) => { params.push(v); where += ` AND ${sql.replace('?', '$' + params.length)}`; };
  if (f.stage) add('l.stage = ?', f.stage);
  if (f.source) add('l.source = ?', f.source);
  if (f.vehicleId) add('l.vehicle_id = ?', f.vehicleId);
  if (f.assignedTo === 'none') where += ' AND l.assigned_to IS NULL';
  else if (f.assignedTo) add('l.assigned_to = ?', f.assignedTo);
  if (f.q) add("(l.name ILIKE ? OR coalesce(l.email,'') ILIKE ? OR coalesce(l.phone,'') ILIKE ?)".replaceAll('?', '$' + (params.length + 1)), `%${f.q}%`);
  if (f.from) add('l.created_at >= ?', f.from);
  if (f.to) add('l.created_at <= ?', f.to);
  where += visibility(actor, params);
  const rows = await query(`SELECT ${SELECT} ${FROM} WHERE ${where} ORDER BY l.created_at DESC LIMIT 500`, params);
  return rows.map(mapLead);
}

/** Visão Kanban: colunas na ordem do funil, cada uma com seus leads. */
export async function pipeline(storeId: string, actor: Actor) {
  const leads = await list(storeId, actor, {});
  return STAGES.map((stage) => ({ stage, leads: leads.filter((l) => l.stage === stage) }));
}

export async function get(storeId: string, id: string, actor: Actor) {
  await owned(storeId, id, actor);
  const row = await one<any>(`SELECT ${SELECT} ${FROM} WHERE l.id = $1`, [id]);
  const acts = await query(
    `SELECT a.*, u.name AS actor_name FROM lead_activities a LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.lead_id = $1 ORDER BY a.created_at DESC LIMIT 200`, [id]);
  const conv = await one<any>('SELECT id FROM conversations WHERE lead_id = $1 ORDER BY created_at LIMIT 1', [id]);
  return {
    lead: mapLead(row),
    conversationId: conv?.id ?? null,
    activities: acts.map((a) => ({
      id: a.id, type: a.type, content: a.content, data: a.data, actorName: a.actor_name,
      scheduledFor: a.scheduled_for, createdAt: a.created_at,
    })),
  };
}

export async function createManual(storeId: string, actor: Actor, input: z.infer<typeof manualLeadSchema>) {
  if (input.vehicleId) {
    const v = await one('SELECT 1 FROM vehicles WHERE id = $1 AND store_id = $2', [input.vehicleId, storeId]);
    if (!v) throw badRequest('Veículo não pertence a esta loja');
  }
  const l = await one<any>(
    `INSERT INTO leads (store_id, vehicle_id, name, phone, email, source, assigned_to)
     VALUES ($1,$2,$3,$4,$5,'manual',$6) RETURNING id`,
    [storeId, input.vehicleId ?? null, input.name, input.phone ?? null, input.email ?? null, actor.id]);
  await activity(l.id, storeId, actor.id, 'created', 'Lead cadastrado manualmente');
  return get(storeId, l.id, actor);
}

/**
 * Chamado pelo marketplace: transforma o interesse do comprador em lead (deduplicado por
 * comprador + veículo enquanto estiver em aberto) e avisa a equipe da loja.
 */
export async function createFromBuyer(
  buyer: { id: string; name: string; phone?: string | null; email: string },
  vehicle: { id: string; store_id: string; brand: string; model: string },
  source: (typeof SOURCES)[number],
  db?: Queryable,
) {
  const existing = await one<any>(
    `SELECT * FROM leads WHERE store_id = $1 AND buyer_id = $2 AND vehicle_id = $3 AND stage NOT IN ('won','lost')`,
    [vehicle.store_id, buyer.id, vehicle.id], db);
  if (existing) return { lead: existing, created: false };
  const lead = await one<any>(
    `INSERT INTO leads (store_id, vehicle_id, buyer_id, name, phone, email, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [vehicle.store_id, vehicle.id, buyer.id, buyer.name, buyer.phone ?? null, buyer.email, source], db);
  await activity(lead.id, vehicle.store_id, buyer.id, 'created', `Lead criado via ${source}`, { source }, null, db);
  await notifyStore(vehicle.store_id, {
    type: 'new_lead',
    title: 'Novo lead',
    body: `${buyer.name} tem interesse em ${vehicle.brand} ${vehicle.model}.`,
    data: { leadId: lead.id, vehicleId: vehicle.id },
  }, {}, db);
  return { lead, created: true };
}

export async function move(storeId: string, actor: Actor, id: string, input: z.infer<typeof moveSchema>) {
  const l = await owned(storeId, id, actor);
  if (l.stage === input.stage) return get(storeId, id, actor);
  if (input.stage === 'lost' && !input.lostReason) throw badRequest('Informe o motivo da perda');
  await withTransaction(async (db) => {
    const closed = input.stage === 'won' || input.stage === 'lost';
    await query(
      `UPDATE leads SET stage = $2, stage_changed_at = now(), updated_at = now(),
         lost_reason = $3, closed_at = $4,
         first_response_at = COALESCE(first_response_at, CASE WHEN $5 THEN now() END),
         assigned_to = COALESCE(assigned_to, $6)
       WHERE id = $1`,
      [id, input.stage, input.stage === 'lost' ? input.lostReason : null, closed ? new Date() : null,
        l.stage === 'new', actor.id], db);
    await activity(id, storeId, actor.id, 'stage_change', input.lostReason ?? null, { from: l.stage, to: input.stage }, null, db);
    await audit({ actorId: actor.id, storeId, action: 'lead.stage', entityType: 'lead', entityId: id, data: { from: l.stage, to: input.stage } }, db);
  });
  if (input.stage === 'won' && input.markVehicleSold && l.vehicle_id) {
    const v = await one<any>('SELECT status FROM vehicles WHERE id = $1', [l.vehicle_id]);
    if (v && ['published', 'reserved'].includes(v.status)) await changeStatus(storeId, actor.id, l.vehicle_id, 'sold');
  }
  return get(storeId, id, actor);
}

export async function assign(storeId: string, actor: Actor, id: string, userId: string | null) {
  const l = await owned(storeId, id, actor);
  if (actor.role === 'seller' && userId !== actor.id) throw forbidden('Vendedores só podem assumir leads para si');
  if (userId) {
    const m = await one('SELECT 1 FROM store_members WHERE store_id = $1 AND user_id = $2 AND status = \'active\'', [storeId, userId]);
    if (!m) throw badRequest('Usuário não pertence à equipe desta loja');
  }
  await query('UPDATE leads SET assigned_to = $2, updated_at = now() WHERE id = $1', [id, userId]);
  await activity(id, storeId, actor.id, 'assignment', null, { from: l.assigned_to, to: userId });
  if (userId && userId !== actor.id) {
    await notify({ userId, storeId, type: 'lead_assigned', title: 'Lead atribuído a você', body: l.name, data: { leadId: id } });
  }
  await audit({ actorId: actor.id, storeId, action: 'lead.assign', entityType: 'lead', entityId: id, data: { to: userId } });
  return get(storeId, id, actor);
}

export async function addActivity(storeId: string, actor: Actor, id: string, input: z.infer<typeof activitySchema>) {
  await owned(storeId, id, actor);
  if (input.type === 'followup' && !input.scheduledFor) throw badRequest('Informe a data do retorno');
  await activity(id, storeId, actor.id, input.type, input.content, {}, input.scheduledFor ?? null);
  if (input.type === 'followup') {
    await query('UPDATE leads SET next_followup_at = $2, updated_at = now() WHERE id = $1', [id, input.scheduledFor]);
  }
  await query('UPDATE leads SET first_response_at = COALESCE(first_response_at, now()) WHERE id = $1', [id]);
  return get(storeId, id, actor);
}

/** Classificação assistida por IA (apenas sugestão — não altera o lead). */
export async function classify(storeId: string, actor: Actor, id: string) {
  const l = await owned(storeId, id, actor);
  const msgs = await query<any>(
    `SELECT m.sender_side AS side, m.body, m.created_at AS "createdAt" FROM messages m
       JOIN conversations c ON c.id = m.conversation_id WHERE c.lead_id = $1 ORDER BY m.created_at`, [id]);
  return {
    classification: await ai.classifyLead({
      stage: l.stage, source: l.source, messages: msgs, hasPhone: !!l.phone,
      daysSinceCreated: (Date.now() - new Date(l.created_at).getTime()) / 86400_000,
    }),
    provider: ai.name,
  };
}
