import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { notifyStore } from '../../shared/notifications.js';
import { mapAdminPlan, planSchema, markPaymentPaid } from '../billing/billing.service.js';
import { assertPriceMatchesPlan } from '../billing/stripe.service.js';

export const pageSchema = z.object({
  q: z.string().trim().max(80).optional(),
  status: z.string().max(30).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});
type Page = z.infer<typeof pageSchema>;
const offset = (p: Page) => (p.page - 1) * p.pageSize;

export async function overview() {
  const r = await one<any>(
    `SELECT (SELECT count(*)::int FROM users WHERE deleted_at IS NULL) AS users,
            (SELECT count(*)::int FROM companies) AS companies,
            (SELECT count(*)::int FROM stores) AS stores,
            (SELECT count(*)::int FROM vehicles WHERE status IN ('published','reserved')) AS vehicles_live,
            (SELECT count(*)::int FROM leads) AS leads,
            (SELECT count(*)::int FROM leads WHERE stage = 'won') AS sales,
            (SELECT count(*)::int FROM conversations) AS conversations,
            (SELECT count(*)::int FROM reports WHERE status = 'open') AS open_reports,
            (SELECT count(*)::int FROM subscriptions WHERE status IN ('active','trialing')) AS active_subs,
            (SELECT count(*)::int FROM subscriptions WHERE status = 'past_due') AS past_due,
            (SELECT coalesce(sum(CASE WHEN p.billing_interval = 'year' THEN p.price_cents / 12 ELSE p.price_cents END), 0)::bigint
               FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.status = 'active') AS mrr_cents,
            (SELECT count(*)::int FROM users WHERE created_at > now() - interval '7 days' AND deleted_at IS NULL) AS new_users_7d`);
  return {
    users: r.users, companies: r.companies, stores: r.stores, liveVehicles: r.vehicles_live, leads: r.leads, sales: r.sales,
    conversations: r.conversations, openReports: r.open_reports, activeSubscriptions: r.active_subs, pastDueSubscriptions: r.past_due,
    mrrCents: r.mrr_cents, newUsers7d: r.new_users_7d,
  };
}

export async function listUsers(f: Page) {
  const p: unknown[] = [];
  let where = 'u.deleted_at IS NULL';
  if (f.q) { p.push(`%${f.q}%`); where += ` AND (u.name ILIKE $1 OR u.email ILIKE $1)`; }
  if (f.status) { p.push(f.status); where += ` AND u.status = $${p.length}`; }
  const total = await one<any>(`SELECT count(*)::int AS n FROM users u WHERE ${where}`, p);
  p.push(f.pageSize, offset(f));
  const rows = await query<any>(
    `SELECT u.id, u.name, u.email, u.status, u.is_platform_admin, u.created_at,
            (SELECT count(*)::int FROM store_members m WHERE m.user_id = u.id AND m.status = 'active') AS stores
       FROM users u WHERE ${where} ORDER BY u.created_at DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p);
  return { total: total.n, items: rows.map((u) => ({ id: u.id, name: u.name, email: u.email, status: u.status, isPlatformAdmin: u.is_platform_admin, stores: u.stores, createdAt: u.created_at })) };
}

export async function setUserStatus(actorId: string, userId: string, status: 'active' | 'blocked') {
  if (actorId === userId) throw badRequest('Você não pode alterar o próprio status');
  const u = await one<any>('UPDATE users SET status = $2, updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id', [userId, status]);
  if (!u) throw notFound('Usuário não encontrado');
  if (status === 'blocked') await query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
  await audit({ actorId, action: `admin.user_${status}`, entityType: 'user', entityId: userId });
}

export async function listStores(f: Page) {
  const p: unknown[] = [];
  let where = 'true';
  if (f.q) { p.push(`%${f.q}%`); where += ` AND (s.name ILIKE $1 OR c.name ILIKE $1 OR s.city ILIKE $1)`; }
  if (f.status) { p.push(f.status); where += ` AND s.status = $${p.length}`; }
  const total = await one<any>(`SELECT count(*)::int AS n FROM stores s JOIN companies c ON c.id = s.company_id WHERE ${where}`, p);
  p.push(f.pageSize, offset(f));
  const rows = await query<any>(
    `SELECT s.id, s.name, s.slug, s.city, s.state, s.status, s.created_at, c.name AS company,
            (SELECT count(*)::int FROM vehicles v WHERE v.store_id = s.id AND v.status IN ('published','reserved')) AS vehicles,
            (SELECT count(*)::int FROM leads l WHERE l.store_id = s.id) AS leads,
            (SELECT pl.name FROM subscriptions sb JOIN plans pl ON pl.id = sb.plan_id WHERE sb.store_id = s.id AND sb.status <> 'canceled' LIMIT 1) AS plan
       FROM stores s JOIN companies c ON c.id = s.company_id WHERE ${where}
      ORDER BY s.created_at DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p);
  return { total: total.n, items: rows.map((s) => ({ id: s.id, name: s.name, slug: s.slug, city: s.city, state: s.state, status: s.status, company: s.company, vehicles: s.vehicles, leads: s.leads, plan: s.plan, createdAt: s.created_at })) };
}

export async function setStoreStatus(actorId: string, storeId: string, status: 'active' | 'suspended') {
  const s = await one<any>('UPDATE stores SET status = $2, updated_at = now() WHERE id = $1 RETURNING id', [storeId, status]);
  if (!s) throw notFound('Loja não encontrada');
  await audit({ actorId, storeId, action: `admin.store_${status}`, entityType: 'store', entityId: storeId });
}

export async function listVehicles(f: Page) {
  const p: unknown[] = [];
  let where = 'true';
  if (f.q) { p.push(`%${f.q}%`); where += ` AND (v.brand || ' ' || v.model) ILIKE $1`; }
  if (f.status) { p.push(f.status); where += ` AND v.status = $${p.length}`; }
  const total = await one<any>(`SELECT count(*)::int AS n FROM vehicles v WHERE ${where}`, p);
  p.push(f.pageSize, offset(f));
  const rows = await query<any>(
    `SELECT v.id, v.brand, v.model, v.model_year, v.price_cents, v.status, v.created_at, s.name AS store
       FROM vehicles v JOIN stores s ON s.id = v.store_id WHERE ${where}
      ORDER BY v.created_at DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p);
  return { total: total.n, items: rows.map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}`, priceCents: v.price_cents, status: v.status, store: v.store, createdAt: v.created_at })) };
}

/** Moderação: remove o anúncio do marketplace (arquiva), registra e avisa a loja. Não apaga dados. */
export async function moderateVehicle(actorId: string, vehicleId: string, reason: string) {
  const v = await one<any>('SELECT id, store_id, brand, model, status FROM vehicles WHERE id = $1', [vehicleId]);
  if (!v) throw notFound('Anúncio não encontrado');
  await withTransaction(async (db) => {
    await query(`UPDATE vehicles SET status = 'archived', updated_at = now() WHERE id = $1`, [vehicleId], db);
    await query(`INSERT INTO vehicle_events (vehicle_id, store_id, actor_id, type, data) VALUES ($1,$2,$3,'moderated',$4)`,
      [vehicleId, v.store_id, actorId, JSON.stringify({ from: v.status, reason })], db);
    await audit({ actorId, storeId: v.store_id, action: 'admin.vehicle_moderated', entityType: 'vehicle', entityId: vehicleId, data: { reason } }, db);
  });
  await notifyStore(v.store_id, { type: 'listing_moderated', title: 'Anúncio removido pela moderação', body: `${v.brand} ${v.model}: ${reason}` }, {});
}

// ---- Planos (preços configuráveis) ----
export async function listPlans() {
  return (await query('SELECT * FROM plans ORDER BY is_active DESC, price_cents')).map(mapAdminPlan);
}

export async function createPlan(actorId: string, input: z.infer<typeof planSchema>) {
  if (input.stripePriceId) await assertPriceMatchesPlan(input.stripePriceId, input);
  const dupe = input.stripePriceId && await one('SELECT 1 FROM plans WHERE stripe_price_id = $1', [input.stripePriceId]);
  if (dupe) throw conflict('Este Price do Stripe já está vinculado a outro plano');
  const p = await one<any>(
    `INSERT INTO plans (code, name, description, price_cents, currency, billing_interval, max_vehicles, max_members, max_photos_per_vehicle, features, is_active, stripe_price_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [input.code, input.name, input.description ?? null, input.priceCents, input.currency, input.billingInterval,
      input.maxVehicles ?? null, input.maxMembers ?? null, input.maxPhotosPerVehicle ?? null, JSON.stringify(input.features), input.isActive, input.stripePriceId ?? null]);
  await audit({ actorId, action: 'admin.plan_create', entityType: 'plan', entityId: p.id, data: { code: input.code, priceCents: input.priceCents } });
  return mapAdminPlan(p);
}

export const planUpdateSchema = planSchema.omit({ code: true }).partial();
export async function updatePlan(actorId: string, id: string, input: z.infer<typeof planUpdateSchema>) {
  const map: Record<string, string> = {
    name: 'name', description: 'description', priceCents: 'price_cents', currency: 'currency', billingInterval: 'billing_interval',
    maxVehicles: 'max_vehicles', maxMembers: 'max_members', maxPhotosPerVehicle: 'max_photos_per_vehicle', features: 'features', isActive: 'is_active', stripePriceId: 'stripe_price_id',
  };
  const current = await one<any>('SELECT * FROM plans WHERE id = $1', [id]);
  if (!current) throw notFound('Plano não encontrado');
  // Revalida com o Stripe sempre que o vínculo existir e valor/moeda/periodicidade ou o próprio Price mudarem.
  const merged = {
    priceCents: input.priceCents ?? Number(current.price_cents), currency: input.currency ?? current.currency,
    billingInterval: input.billingInterval ?? current.billing_interval,
  };
  const priceId = input.stripePriceId === undefined ? current.stripe_price_id : input.stripePriceId;
  const touchesPrice = input.stripePriceId !== undefined || input.priceCents !== undefined || input.currency !== undefined || input.billingInterval !== undefined;
  if (priceId && touchesPrice) await assertPriceMatchesPlan(priceId, merged);
  if (input.stripePriceId && input.stripePriceId !== current.stripe_price_id && await one('SELECT 1 FROM plans WHERE stripe_price_id = $1 AND id <> $2', [input.stripePriceId, id])) throw conflict('Este Price do Stripe já está vinculado a outro plano');
  const sets: string[] = [];
  const p: unknown[] = [id];
  for (const [k, col] of Object.entries(map)) {
    const val = (input as any)[k];
    if (val === undefined) continue;
    p.push(k === 'features' ? JSON.stringify(val) : val);
    sets.push(`${col} = $${p.length}`);
  }
  if (!sets.length) throw badRequest('Nada para atualizar');
  const row = await one<any>(`UPDATE plans SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`, p);
  if (!row) throw notFound('Plano não encontrado');
  await audit({ actorId, action: 'admin.plan_update', entityType: 'plan', entityId: id, data: input as Record<string, unknown> });
  return mapAdminPlan(row);
}

export async function listSubscriptions(f: Page) {
  const p: unknown[] = [];
  let where = 'true';
  if (f.status) { p.push(f.status); where += ` AND sb.status = $1`; }
  const rows = await query<any>(
    `SELECT sb.id, sb.status, sb.current_period_end, sb.cancel_at_period_end, s.name AS store, pl.name AS plan, pl.price_cents,
            (SELECT id FROM payments py WHERE py.subscription_id = sb.id AND py.status = 'pending' ORDER BY created_at DESC LIMIT 1) AS pending_payment_id
       FROM subscriptions sb JOIN stores s ON s.id = sb.store_id JOIN plans pl ON pl.id = sb.plan_id
      WHERE ${where} ORDER BY sb.created_at DESC LIMIT 200`, p);
  return rows.map((r) => ({ id: r.id, status: r.status, store: r.store, plan: r.plan, priceCents: r.price_cents, currentPeriodEnd: r.current_period_end, cancelAtPeriodEnd: r.cancel_at_period_end, pendingPaymentId: r.pending_payment_id }));
}
export { markPaymentPaid };

// ---- Denúncias ----
export async function listReports(status?: string) {
  const p: unknown[] = [];
  let where = 'true';
  if (status) { p.push(status); where += ' AND r.status = $1'; }
  const rows = await query<any>(
    `SELECT r.*, u.name AS reporter, v.brand, v.model, v.model_year, s.name AS store
       FROM reports r JOIN users u ON u.id = r.reporter_id LEFT JOIN vehicles v ON v.id = r.vehicle_id LEFT JOIN stores s ON s.id = r.store_id
      WHERE ${where} ORDER BY (r.status = 'open') DESC, r.created_at DESC LIMIT 200`, p);
  return rows.map((r) => ({
    id: r.id, reason: r.reason, details: r.details, status: r.status, reporter: r.reporter, store: r.store, vehicleId: r.vehicle_id,
    vehicle: r.brand ? `${r.brand} ${r.model} ${r.model_year}` : null, resolutionNote: r.resolution_note, createdAt: r.created_at, resolvedAt: r.resolved_at,
  }));
}

export const resolveSchema = z.object({
  status: z.enum(['resolved', 'dismissed']),
  note: z.string().trim().max(500).optional(),
  archiveVehicle: z.boolean().default(false),
});
export async function resolveReport(actorId: string, id: string, input: z.infer<typeof resolveSchema>) {
  const r = await one<any>('SELECT * FROM reports WHERE id = $1', [id]);
  if (!r) throw notFound('Denúncia não encontrada');
  if (r.status !== 'open') throw badRequest('Denúncia já tratada');
  await query(`UPDATE reports SET status = $2, resolution_note = $3, resolved_by = $4, resolved_at = now() WHERE id = $1`, [id, input.status, input.note ?? null, actorId]);
  await audit({ actorId, storeId: r.store_id, action: `admin.report_${input.status}`, entityType: 'report', entityId: id });
  if (input.archiveVehicle && r.vehicle_id) await moderateVehicle(actorId, r.vehicle_id, input.note ?? 'Removido após denúncia');
}

// ---- Auditoria ----
export async function listAudit(f: Page & { action?: string; storeId?: string }) {
  const p: unknown[] = [];
  let where = 'true';
  if (f.action) { p.push(`${f.action}%`); where += ` AND a.action ILIKE $${p.length}`; }
  if (f.storeId) { p.push(f.storeId); where += ` AND a.store_id = $${p.length}`; }
  p.push(f.pageSize, offset(f));
  const rows = await query<any>(
    `SELECT a.*, u.name AS actor, s.name AS store FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id LEFT JOIN stores s ON s.id = a.store_id
      WHERE ${where} ORDER BY a.created_at DESC LIMIT $${p.length - 1} OFFSET $${p.length}`, p);
  return rows.map((a) => ({ id: a.id, action: a.action, actor: a.actor, store: a.store, entityType: a.entity_type, entityId: a.entity_id, data: a.data, ip: a.ip, createdAt: a.created_at }));
}
