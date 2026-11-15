import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { STAGES, SOURCES, type Actor } from '../leads/leads.service.js';

export const rangeSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
export const reportSchema = rangeSchema.extend({
  sellerId: z.string().optional(), // uuid ou 'none'
  vehicleId: z.string().uuid().optional(),
  source: z.enum(SOURCES).optional(),
  stage: z.enum(STAGES).optional(),
  outcome: z.enum(['won', 'lost', 'open']).optional(),
});

function window(r: { from?: Date; to?: Date }) {
  const to = r.to ?? new Date();
  const from = r.from ?? new Date(to.getTime() - 30 * 86400_000);
  return { from, to };
}

/** Vendedor enxerga apenas métricas de leads próprios ou sem responsável (mesma regra do CRM). */
function leadScope(actor: Actor, params: unknown[]) {
  if (actor.role !== 'seller') return '';
  params.push(actor.id);
  return ` AND (l.assigned_to = $${params.length} OR l.assigned_to IS NULL)`;
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

export async function dashboard(storeId: string, actor: Actor, r: z.infer<typeof rangeSchema>) {
  const { from, to } = window(r);
  const p: unknown[] = [storeId, from, to];
  const scope = leadScope(actor, p);

  const veh = await one<any>(
    `SELECT count(*) FILTER (WHERE status NOT IN ('draft','archived'))::int AS announced,
            count(*) FILTER (WHERE status = 'published')::int AS available,
            count(*) FILTER (WHERE status = 'reserved')::int AS reserved,
            count(*) FILTER (WHERE status = 'sold')::int AS sold_total,
            count(*) FILTER (WHERE status = 'draft')::int AS drafts
       FROM vehicles WHERE store_id = $1`, [storeId]);

  const leads = await one<any>(
    `SELECT count(*) FILTER (WHERE l.created_at BETWEEN $2 AND $3)::int AS received,
            count(*) FILTER (WHERE l.stage = 'new')::int AS new_now,
            count(*) FILTER (WHERE l.stage IN ('first_contact','in_service','negotiation','proposal_sent'))::int AS in_progress,
            count(*) FILTER (WHERE l.stage IN ('negotiation','proposal_sent'))::int AS negotiating,
            count(*) FILTER (WHERE l.stage = 'won' AND l.closed_at BETWEEN $2 AND $3)::int AS won,
            count(*) FILTER (WHERE l.stage = 'won' AND l.created_at BETWEEN $2 AND $3)::int AS won_from_received,
            count(*) FILTER (WHERE l.next_followup_at IS NOT NULL AND l.next_followup_at <= now() AND l.stage NOT IN ('won','lost'))::int AS followups_due
       FROM leads l WHERE l.store_id = $1${scope}`, p);

  const topViewed = await query<any>(
    `SELECT v.id, v.brand, v.model, v.model_year, v.views_count FROM vehicles v
      WHERE v.store_id = $1 AND v.status IN ('published','reserved') ORDER BY v.views_count DESC, v.created_at DESC LIMIT 5`, [storeId]);
  const topFav = await query<any>(
    `SELECT v.id, v.brand, v.model, v.model_year, count(f.user_id)::int AS favorites FROM vehicles v
       LEFT JOIN favorites f ON f.vehicle_id = v.id WHERE v.store_id = $1 AND v.status IN ('published','reserved')
      GROUP BY v.id ORDER BY favorites DESC, v.created_at DESC LIMIT 5`, [storeId]);

  const series = await query<any>(
    `SELECT to_char(d::date, 'YYYY-MM-DD') AS day,
            (SELECT count(*)::int FROM leads l WHERE l.store_id = $1 AND l.created_at::date = d::date${scope}) AS leads,
            (SELECT count(*)::int FROM leads l WHERE l.store_id = $1 AND l.stage = 'won' AND l.closed_at::date = d::date${scope}) AS won
       FROM generate_series($2::date, $3::date, interval '1 day') d ORDER BY d`, p);

  const sellers = actor.role === 'seller' ? [] : await sellerPerformance(storeId, from, to);
  const unreadMessages = await one<any>(
    `SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.store_id = $1 AND m.sender_side = 'buyer' AND m.read_at IS NULL`, [storeId]);

  return {
    period: { from, to },
    vehicles: { announced: veh.announced, available: veh.available, reserved: veh.reserved, soldTotal: veh.sold_total, drafts: veh.drafts },
    leads: {
      received: leads.received, new: leads.new_now, inProgress: leads.in_progress, negotiating: leads.negotiating,
      followupsDue: leads.followups_due, unreadMessages: unreadMessages?.n ?? 0,
    },
    sales: { count: leads.won, conversionRate: pct(leads.won_from_received, leads.received) },
    topViewed: topViewed.map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}`, value: v.views_count })),
    topFavorited: topFav.map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}`, value: v.favorites })),
    series, sellers,
  };
}

async function sellerPerformance(storeId: string, from: Date, to: Date) {
  const rows = await query<any>(
    `SELECT u.id, u.name, m.role,
            count(l.id) FILTER (WHERE l.created_at BETWEEN $2 AND $3)::int AS leads,
            count(l.id) FILTER (WHERE l.stage = 'won' AND l.closed_at BETWEEN $2 AND $3)::int AS won,
            count(l.id) FILTER (WHERE l.stage IN ('first_contact','in_service','negotiation','proposal_sent'))::int AS active,
            round(avg(extract(epoch FROM (l.first_response_at - l.created_at)) / 60)
                  FILTER (WHERE l.first_response_at IS NOT NULL AND l.created_at BETWEEN $2 AND $3))::int AS avg_response_min
       FROM store_members m JOIN users u ON u.id = m.user_id
       LEFT JOIN leads l ON l.assigned_to = u.id AND l.store_id = m.store_id
      WHERE m.store_id = $1 AND m.status = 'active' GROUP BY u.id, u.name, m.role ORDER BY won DESC, leads DESC`, [storeId, from, to]);
  return rows.map((s) => ({
    userId: s.id, name: s.name, role: s.role, leads: s.leads, won: s.won, active: s.active,
    conversionRate: pct(s.won, s.leads), avgResponseMinutes: s.avg_response_min,
  }));
}

/** Indicadores comerciais (3.8). */
export async function indicators(storeId: string, actor: Actor, r: z.infer<typeof rangeSchema>) {
  const { from, to } = window(r);
  const p: unknown[] = [storeId, from, to];
  const scope = leadScope(actor, p);
  const base = `FROM leads l WHERE l.store_id = $1 AND l.created_at BETWEEN $2 AND $3${scope}`;

  const t = await one<any>(
    `SELECT count(*)::int AS received,
            count(*) FILTER (WHERE first_response_at IS NOT NULL)::int AS attended,
            count(*) FILTER (WHERE stage = 'won')::int AS won,
            round(avg(extract(epoch FROM (first_response_at - created_at)) / 60) FILTER (WHERE first_response_at IS NOT NULL))::int AS avg_min
       ${base}`, p);
  const bySource = await query<any>(`SELECT l.source, count(*)::int AS leads, count(*) FILTER (WHERE l.stage='won')::int AS won ${base} GROUP BY 1 ORDER BY 2 DESC`, p);
  const lost = await query<any>(`SELECT coalesce(l.lost_reason,'Não informado') AS reason, count(*)::int AS n ${base} AND l.stage = 'lost' GROUP BY 1 ORDER BY 2 DESC`, p);
  const byStage = await query<any>(`SELECT l.stage, count(*)::int AS n ${base} GROUP BY 1`, p);
  const bySeller = actor.role === 'seller' ? [] : await sellerPerformance(storeId, from, to);
  const byVehicle = await query<any>(
    `SELECT v.id, v.brand, v.model, v.model_year, count(*) FILTER (WHERE l.stage = 'won')::int AS sales, count(*)::int AS leads
       FROM leads l JOIN vehicles v ON v.id = l.vehicle_id
      WHERE l.store_id = $1 AND l.created_at BETWEEN $2 AND $3${scope} GROUP BY v.id ORDER BY sales DESC, leads DESC LIMIT 10`, p);
  const wanted = await query<any>(
    `SELECT v.id, v.brand, v.model, v.model_year,
            v.views_count AS views,
            (SELECT count(*)::int FROM favorites f WHERE f.vehicle_id = v.id) AS favorites,
            (SELECT count(*)::int FROM leads l WHERE l.vehicle_id = v.id) AS leads
       FROM vehicles v WHERE v.store_id = $1 AND v.status IN ('published','reserved')
      ORDER BY (v.views_count + 5 * (SELECT count(*) FROM favorites f WHERE f.vehicle_id = v.id) + 10 * (SELECT count(*) FROM leads l WHERE l.vehicle_id = v.id)) DESC LIMIT 10`, [storeId]);

  return {
    period: { from, to },
    received: t.received, attended: t.attended, attendedRate: pct(t.attended, t.received),
    avgResponseMinutes: t.avg_min, sales: t.won, conversionRate: pct(t.won, t.received),
    bySource: bySource.map((s) => ({ source: s.source, leads: s.leads, won: s.won })),
    byStage: STAGES.map((s) => ({ stage: s, count: byStage.find((b) => b.stage === s)?.n ?? 0 })),
    lostReasons: lost.map((x) => ({ reason: x.reason, count: x.n })),
    bySeller,
    byVehicle: byVehicle.map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}`, leads: v.leads, sales: v.sales })),
    mostWanted: wanted.map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}`, views: v.views, favorites: v.favorites, leads: v.leads })),
  };
}

/** Relatório de conversão (3.10): linhas filtráveis + totais. */
export async function report(storeId: string, actor: Actor, f: z.infer<typeof reportSchema>) {
  const { from, to } = window(f);
  const p: unknown[] = [storeId, from, to];
  let where = 'l.store_id = $1 AND l.created_at BETWEEN $2 AND $3';
  const add = (sql: string, v: unknown) => { p.push(v); where += ' AND ' + sql.replace('?', '$' + p.length); };
  if (f.sellerId === 'none') where += ' AND l.assigned_to IS NULL';
  else if (f.sellerId) add('l.assigned_to = ?::uuid', f.sellerId);
  if (f.vehicleId) add('l.vehicle_id = ?', f.vehicleId);
  if (f.source) add('l.source = ?', f.source);
  if (f.stage) add('l.stage = ?', f.stage);
  if (f.outcome === 'won') where += " AND l.stage = 'won'";
  if (f.outcome === 'lost') where += " AND l.stage = 'lost'";
  if (f.outcome === 'open') where += " AND l.stage NOT IN ('won','lost')";
  where += leadScope(actor, p);
  const rows = await query<any>(
    `SELECT l.id, l.name, l.phone, l.email, l.source, l.stage, l.lost_reason, l.created_at, l.closed_at, l.first_response_at,
            au.name AS seller, v.brand, v.model, v.model_year, v.price_cents
       FROM leads l LEFT JOIN users au ON au.id = l.assigned_to LEFT JOIN vehicles v ON v.id = l.vehicle_id
      WHERE ${where} ORDER BY l.created_at DESC LIMIT 5000`, p);
  const total = rows.length;
  const won = rows.filter((x) => x.stage === 'won');
  return {
    period: { from, to },
    summary: {
      total, won: won.length, lost: rows.filter((x) => x.stage === 'lost').length,
      open: rows.filter((x) => !['won', 'lost'].includes(x.stage)).length,
      conversionRate: pct(won.length, total),
      revenueCents: won.reduce((s, x) => s + (x.price_cents ?? 0), 0),
    },
    rows: rows.map((x) => ({
      id: x.id, name: x.name, phone: x.phone, email: x.email, source: x.source, stage: x.stage, lostReason: x.lost_reason,
      seller: x.seller, vehicle: x.brand ? `${x.brand} ${x.model} ${x.model_year}` : null, priceCents: x.price_cents,
      createdAt: x.created_at, closedAt: x.closed_at, firstResponseAt: x.first_response_at,
    })),
  };
}

const csvCell = (v: unknown) => {
  let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // evita injeção de fórmula em planilhas
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: Awaited<ReturnType<typeof report>>['rows']) {
  const head = ['Nome', 'Telefone', 'E-mail', 'Origem', 'Etapa', 'Motivo da perda', 'Responsável', 'Veículo', 'Valor anunciado (R$)', 'Entrada', 'Primeira resposta', 'Fechamento'];
  const lines = rows.map((r) => [
    r.name, r.phone, r.email, r.source, r.stage, r.lostReason, r.seller, r.vehicle,
    r.priceCents != null ? (r.priceCents / 100).toFixed(2) : '', r.createdAt, r.firstResponseAt, r.closedAt,
  ].map(csvCell).join(','));
  return '﻿' + [head.join(','), ...lines].join('\r\n');
}

/**
 * Match (3.7): conexões entre compradores e a loja.
 * Privacidade (LGPD): identidade só aparece para quem seguiu a loja com `share_profile`
 * ou já entrou em contato (lead). Demais interessados entram apenas como contagem anônima.
 */
export async function matches(storeId: string) {
  const interest = await query<any>(
    `SELECT v.id, v.brand, v.model, v.model_year,
            (SELECT count(*)::int FROM favorites f WHERE f.vehicle_id = v.id) AS favorites,
            (SELECT count(DISTINCT e.user_id)::int FROM interest_events e WHERE e.vehicle_id = v.id AND e.type = 'swipe_like') AS likes
       FROM vehicles v WHERE v.store_id = $1 AND v.status IN ('published','reserved')
      ORDER BY favorites DESC, likes DESC LIMIT 10`, [storeId]);
  const followers = await query<any>(
    `SELECT u.id, u.name, u.city, u.state, bp.preferred_categories, bp.preferred_brands, bp.price_min_cents, bp.price_max_cents
       FROM store_follows f JOIN users u ON u.id = f.user_id AND u.deleted_at IS NULL
       LEFT JOIN buyer_profiles bp ON bp.user_id = u.id
      WHERE f.store_id = $1 AND f.share_profile = true ORDER BY f.created_at DESC LIMIT 100`, [storeId]);
  const stock = await query<any>(`SELECT id, category, brand, model, model_year, price_cents FROM vehicles WHERE store_id = $1 AND status = 'published'`, [storeId]);
  const compatible = followers.map((b) => {
    const cars = stock.filter((v) => {
      const brandOk = !b.preferred_brands?.length || b.preferred_brands.map((x: string) => x.toLowerCase()).includes(v.brand.toLowerCase());
      const catOk = !b.preferred_categories?.length || b.preferred_categories.includes(v.category);
      const priceOk = (b.price_min_cents == null || v.price_cents >= b.price_min_cents) && (b.price_max_cents == null || v.price_cents <= b.price_max_cents);
      return brandOk && catOk && priceOk;
    });
    return { buyerId: b.id, name: b.name, city: b.city, state: b.state, matchingVehicles: cars.slice(0, 3).map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}` })), matchCount: cars.length };
  }).filter((b) => b.matchCount > 0).sort((a, b) => b.matchCount - a.matchCount);
  const followersTotal = await one<any>('SELECT count(*)::int AS n FROM store_follows WHERE store_id = $1', [storeId]);
  return {
    followersTotal: followersTotal?.n ?? 0,
    visibleFollowers: followers.length,
    interestByVehicle: interest.map((v) => ({ id: v.id, title: `${v.brand} ${v.model} ${v.model_year}`, favorites: v.favorites, swipeLikes: v.likes })),
    compatibleBuyers: compatible,
  };
}
