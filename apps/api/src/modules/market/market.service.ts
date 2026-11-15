import { z } from 'zod';
import { ai } from '../../ai/index.js';
import type { BuyerSignals, VehicleFacts } from '../../ai/provider.js';
import { one, query, withTransaction } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { notifyStore } from '../../shared/notifications.js';
import { audit } from '../../shared/audit.js';
import { createFromBuyer, SOURCES } from '../leads/leads.service.js';
import { mapPhoto, mapVehicle, VEHICLE_SELECT } from '../vehicles/vehicle.mapper.js';
import { postMessage, ensureConversation } from '../chat/chat.service.js';

/** O marketplace lista anúncios publicados e reservados (reservado aparece sinalizado). */
const LISTED = `v.status IN ('published','reserved') AND s.status = 'active'`;
const FROM = `FROM vehicles v JOIN stores s ON s.id = v.store_id`;

export const searchSchema = z.object({
  q: z.string().trim().max(80).optional(),
  category: z.enum(['car', 'motorcycle']).optional(),
  brand: z.string().trim().max(40).optional(),
  model: z.string().trim().max(60).optional(),
  yearMin: z.coerce.number().int().min(1950).optional(),
  yearMax: z.coerce.number().int().max(2100).optional(),
  priceMin: z.coerce.number().int().min(0).optional(), // em centavos
  priceMax: z.coerce.number().int().min(0).optional(),
  mileageMax: z.coerce.number().int().min(0).optional(),
  fuel: z.enum(['gasoline', 'ethanol', 'flex', 'diesel', 'electric', 'hybrid']).optional(),
  transmission: z.enum(['manual', 'automatic', 'cvt', 'automated']).optional(),
  city: z.string().trim().max(80).optional(),
  state: z.string().trim().length(2).toUpperCase().optional(),
  storeId: z.string().uuid().optional(),
  features: z.string().max(300).optional(), // lista separada por vírgula (todas exigidas)
  sort: z.enum(['recent', 'price_asc', 'price_desc', 'year_desc', 'mileage_asc']).default('recent'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
type Search = z.infer<typeof searchSchema>;

const ORDER: Record<Search['sort'], string> = {
  recent: 'v.published_at DESC NULLS LAST, v.created_at DESC',
  price_asc: 'v.price_cents ASC',
  price_desc: 'v.price_cents DESC',
  year_desc: 'v.model_year DESC, v.manufacture_year DESC',
  mileage_asc: 'v.mileage ASC',
};

export async function search(f: Search, userId?: string) {
  const params: unknown[] = [];
  const where = [LISTED];
  const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll('?', '$' + params.length)); };
  if (f.category) add('v.category = ?', f.category);
  if (f.brand) add('v.brand ILIKE ?', f.brand);
  if (f.model) add('v.model ILIKE ?', f.model);
  if (f.yearMin) add('v.model_year >= ?', f.yearMin);
  if (f.yearMax) add('v.model_year <= ?', f.yearMax);
  if (f.priceMin != null) add('v.price_cents >= ?', f.priceMin);
  if (f.priceMax != null) add('v.price_cents <= ?', f.priceMax);
  if (f.mileageMax != null) add('v.mileage <= ?', f.mileageMax);
  if (f.fuel) add('v.fuel = ?', f.fuel);
  if (f.transmission) add('v.transmission = ?', f.transmission);
  if (f.city) add('v.city ILIKE ?', f.city);
  if (f.state) add('v.state = ?', f.state);
  if (f.storeId) add('v.store_id = ?', f.storeId);
  if (f.q) add(`(v.brand || ' ' || v.model || ' ' || coalesce(v.version,'') || ' ' || coalesce(v.color,'')) ILIKE ?`, `%${f.q}%`);
  if (f.features) {
    const list = f.features.split(',').map((x) => x.trim()).filter(Boolean);
    if (list.length) add('v.features @> ?::text[]', list);
  }
  const total = await one<{ n: number }>(`SELECT count(*)::int AS n ${FROM} WHERE ${where.join(' AND ')}`, params);
  const pageParams = [...params, f.pageSize, (f.page - 1) * f.pageSize];
  const rows = await query(
    `SELECT ${VEHICLE_SELECT} ${FROM} WHERE ${where.join(' AND ')} ORDER BY ${ORDER[f.sort]}
      LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`, pageParams);

  // Histórico de buscas (somente usuário logado e somente quando há critério real).
  const { page, pageSize, sort, ...criteria } = f;
  if (userId && f.page === 1 && Object.values(criteria).some((v) => v !== undefined)) {
    await query(`INSERT INTO interest_events (user_id, type, data) VALUES ($1,'search',$2)`,
      [userId, JSON.stringify({ criteria, results: total?.n ?? 0 })]);
  }
  const favSet = userId ? await favoriteIds(userId, rows.map((r) => r.id)) : new Set<string>();
  return {
    total: total?.n ?? 0, page: f.page, pageSize: f.pageSize,
    items: rows.map((r) => ({ ...mapVehicle(r), isFavorite: favSet.has(r.id) })),
  };
}

async function favoriteIds(userId: string, vehicleIds: string[]) {
  if (!vehicleIds.length) return new Set<string>();
  const rows = await query<{ vehicle_id: string }>(
    'SELECT vehicle_id FROM favorites WHERE user_id = $1 AND vehicle_id = ANY($2::uuid[])', [userId, vehicleIds]);
  return new Set(rows.map((r) => r.vehicle_id));
}

/** Opções reais de filtro (marcas/modelos/cidades que existem hoje no marketplace). */
export async function facets() {
  const rows = await query<any>(
    `SELECT v.category, v.brand, v.model, count(*)::int AS n ${FROM} WHERE ${LISTED} GROUP BY 1,2,3 ORDER BY 2,3`);
  const brands = new Map<string, { brand: string; category: string; count: number; models: string[] }>();
  for (const r of rows) {
    const k = `${r.category}|${r.brand}`;
    const b = brands.get(k) ?? { brand: r.brand as string, category: r.category as string, count: 0, models: [] as string[] };
    b.count += r.n; b.models.push(r.model); brands.set(k, b);
  }
  const places = await query<any>(`SELECT v.city, v.state, count(*)::int AS n ${FROM} WHERE ${LISTED} AND v.city IS NOT NULL GROUP BY 1,2 ORDER BY n DESC LIMIT 60`);
  const feats = await query<any>(`SELECT f AS feature, count(*)::int AS n ${FROM}, unnest(v.features) f WHERE ${LISTED} GROUP BY 1 ORDER BY n DESC LIMIT 30`);
  return {
    brands: [...brands.values()],
    cities: places.map((p) => ({ city: p.city, state: p.state, count: p.n })),
    features: feats.map((f) => f.feature),
  };
}

const toFacts = (r: any): VehicleFacts => ({
  id: r.id, category: r.category, brand: r.brand, model: r.model, version: r.version,
  manufactureYear: r.manufacture_year, modelYear: r.model_year, mileage: r.mileage, fuel: r.fuel,
  transmission: r.transmission, engine: r.engine, color: r.color, priceCents: r.price_cents,
  features: r.features ?? [], city: r.city, state: r.state, storeId: r.store_id, publishedAt: r.published_at,
});

async function buyerSignals(userId: string): Promise<BuyerSignals> {
  const u = await one<any>('SELECT city, state FROM users WHERE id = $1', [userId]);
  const bp = await one<any>('SELECT * FROM buyer_profiles WHERE user_id = $1', [userId]);
  const favs = await query<any>(`SELECT v.* FROM favorites f JOIN vehicles v ON v.id = f.vehicle_id WHERE f.user_id = $1`, [userId]);
  const ev = await query<any>(
    `SELECT type, vehicle_id FROM interest_events WHERE user_id = $1 AND vehicle_id IS NOT NULL AND type IN ('view','swipe_pass')
      ORDER BY created_at DESC LIMIT 300`, [userId]);
  return {
    preferredCategories: bp?.preferred_categories ?? [], preferredBrands: bp?.preferred_brands ?? [],
    priceMinCents: bp?.price_min_cents, priceMaxCents: bp?.price_max_cents, city: u?.city, state: u?.state,
    favorites: favs.map(toFacts),
    viewedIds: ev.filter((e) => e.type === 'view').map((e) => e.vehicle_id),
    passedIds: ev.filter((e) => e.type === 'swipe_pass').map((e) => e.vehicle_id),
  };
}

/**
 * Feed personalizado. Anônimo: mais recentes. Logado: ranqueado pela camada de IA
 * (que só usa dados reais do veículo/histórico). `mode=swipe` exclui o que já foi
 * curtido/descartado/favoritado e devolve o baralho de descoberta.
 */
export async function feed(userId: string | undefined, opts: { mode: 'feed' | 'swipe'; limit: number; category?: string }) {
  const params: unknown[] = [];
  let extra = '';
  if (opts.category) { params.push(opts.category); extra += ` AND v.category = $${params.length}`; }
  if (userId) {
    params.push(userId);
    extra += ` AND v.store_id NOT IN (SELECT store_id FROM store_members WHERE user_id = $${params.length} AND status = 'active')`;
    if (opts.mode === 'swipe') {
      extra += ` AND v.status = 'published'
        AND v.id NOT IN (SELECT vehicle_id FROM interest_events WHERE user_id = $${params.length} AND type IN ('swipe_like','swipe_pass') AND vehicle_id IS NOT NULL)
        AND v.id NOT IN (SELECT vehicle_id FROM favorites WHERE user_id = $${params.length})`;
    }
  }
  const rows = await query<any>(
    `SELECT ${VEHICLE_SELECT} ${FROM} WHERE ${LISTED}${extra} ORDER BY v.published_at DESC NULLS LAST LIMIT 150`, params);
  if (!userId) {
    return { personalized: false, items: rows.slice(0, opts.limit).map((r) => ({ ...mapVehicle(r), isFavorite: false, score: 0, reasons: [] as string[] })) };
  }
  const ranked = await ai.rankVehicles(rows.map(toFacts), await buyerSignals(userId));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const favSet = await favoriteIds(userId, rows.map((r) => r.id));
  const items = ranked.slice(0, opts.limit).filter((r) => byId.has(r.vehicleId)).map((r) => ({
    ...mapVehicle(byId.get(r.vehicleId)), isFavorite: favSet.has(r.vehicleId), score: r.score, reasons: r.reasons,
  }));
  return { personalized: true, provider: ai.name, items };
}

export async function detail(id: string, userId?: string) {
  const v = await one<any>(`SELECT ${VEHICLE_SELECT}, s.phone AS store_phone, s.whatsapp AS store_whatsapp, s.description AS store_description
    ${FROM} WHERE v.id = $1 AND ${LISTED}`, [id]).catch((e) => { if (e?.code === '22P02') return null; throw e; });
  if (!v) throw notFound('Anúncio não encontrado ou indisponível');
  const photos = await query('SELECT * FROM vehicle_photos WHERE vehicle_id = $1 ORDER BY is_primary DESC, position, created_at', [id]);
  await query('UPDATE vehicles SET views_count = views_count + 1 WHERE id = $1', [id]);
  let isFavorite = false;
  if (userId) {
    await query(`INSERT INTO interest_events (user_id, type, vehicle_id, store_id) VALUES ($1,'view',$2,$3)`, [userId, id, v.store_id]);
    isFavorite = (await favoriteIds(userId, [id])).has(id);
  }
  return {
    vehicle: {
      ...mapVehicle(v), photos: photos.map(mapPhoto), isFavorite,
      store: { ...mapVehicle(v).store, phone: v.store_phone, whatsapp: v.store_whatsapp, description: v.store_description },
    },
  };
}

/** Semelhantes: mesma categoria, preço ±25% e, preferencialmente, mesma marca/modelo — tudo por dados reais. */
export async function similar(id: string, limit = 6) {
  const v = await one<any>('SELECT * FROM vehicles WHERE id = $1', [id]);
  if (!v) throw notFound('Anúncio não encontrado');
  const rows = await query(
    `SELECT ${VEHICLE_SELECT} ${FROM}
      WHERE ${LISTED} AND v.id <> $1 AND v.category = $2 AND v.price_cents BETWEEN $3 AND $4
      ORDER BY (v.brand = $5)::int DESC, (v.model = $6)::int DESC, abs(v.price_cents - $7) LIMIT $8`,
    [id, v.category, Math.round(v.price_cents * 0.75), Math.round(v.price_cents * 1.25), v.brand, v.model, v.price_cents, limit]);
  return { items: rows.map(mapVehicle) };
}

export async function compare(ids: string[]) {
  if (ids.length < 2 || ids.length > 4) throw badRequest('Selecione de 2 a 4 veículos para comparar');
  const rows = await query(`SELECT ${VEHICLE_SELECT} ${FROM} WHERE v.id = ANY($1::uuid[]) AND ${LISTED}`, [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return { items: ids.filter((i) => byId.has(i)).map((i) => mapVehicle(byId.get(i))) };
}

export async function storeProfile(slug: string, userId?: string) {
  const s = await one<any>(`SELECT id, name, slug, description, phone, whatsapp, city, state, address, logo_url
    FROM stores WHERE slug = $1 AND status = 'active'`, [slug]);
  if (!s) throw notFound('Loja não encontrada');
  const followers = await one<{ n: number }>('SELECT count(*)::int AS n FROM store_follows WHERE store_id = $1', [s.id]);
  const f = userId ? await one<any>('SELECT share_profile FROM store_follows WHERE user_id = $1 AND store_id = $2', [userId, s.id]) : null;
  const vehicles = await search({ storeId: s.id, sort: 'recent', page: 1, pageSize: 50 }, userId);
  return {
    store: {
      id: s.id, name: s.name, slug: s.slug, description: s.description, phone: s.phone, whatsapp: s.whatsapp,
      city: s.city, state: s.state, address: s.address, logoUrl: s.logo_url, followersCount: followers?.n ?? 0,
    },
    isFollowing: !!f, shareProfile: f?.share_profile ?? false, vehicles: vehicles.items,
  };
}

export async function listStores(q?: string) {
  const params: unknown[] = [];
  let where = `s.status = 'active'`;
  if (q) { params.push(`%${q}%`); where += ` AND (s.name ILIKE $1 OR s.city ILIKE $1)`; }
  const rows = await query<any>(
    `SELECT s.id, s.name, s.slug, s.city, s.state, s.logo_url,
            (SELECT count(*)::int FROM vehicles v WHERE v.store_id = s.id AND v.status IN ('published','reserved')) AS vehicles
       FROM stores s WHERE ${where} ORDER BY vehicles DESC, s.name LIMIT 60`, params);
  return rows.map((r) => ({ id: r.id, name: r.name, slug: r.slug, city: r.city, state: r.state, logoUrl: r.logo_url, vehiclesCount: r.vehicles }));
}

// ---------- Favoritos ----------

export async function listFavorites(userId: string) {
  const rows = await query<any>(
    `SELECT ${VEHICLE_SELECT}, f.price_at_favorite_cents, f.created_at AS favorited_at
       ${FROM} JOIN favorites f ON f.vehicle_id = v.id WHERE f.user_id = $1 ORDER BY f.created_at DESC`, [userId]);
  return rows.map((r) => ({
    ...mapVehicle(r), isFavorite: true, favoritedAt: r.favorited_at,
    priceAtFavoriteCents: r.price_at_favorite_cents,
    priceChangeCents: r.price_cents - r.price_at_favorite_cents,
    available: ['published', 'reserved'].includes(r.status),
  }));
}

export async function addFavorite(userId: string, vehicleId: string) {
  const v = await one<any>(`SELECT v.id, v.store_id, v.price_cents ${FROM} WHERE v.id = $1 AND ${LISTED}`, [vehicleId]);
  if (!v) throw notFound('Anúncio não encontrado ou indisponível');
  const res = await query(
    `INSERT INTO favorites (user_id, vehicle_id, price_at_favorite_cents) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING vehicle_id`,
    [userId, vehicleId, v.price_cents]);
  if (res.length) await query(`INSERT INTO interest_events (user_id, type, vehicle_id, store_id) VALUES ($1,'favorite',$2,$3)`, [userId, vehicleId, v.store_id]);
}

export async function removeFavorite(userId: string, vehicleId: string) {
  const res = await query('DELETE FROM favorites WHERE user_id = $1 AND vehicle_id = $2 RETURNING vehicle_id', [userId, vehicleId]);
  if (res.length) await query(`INSERT INTO interest_events (user_id, type, vehicle_id) VALUES ($1,'unfavorite',$2)`, [userId, vehicleId]);
}

export async function swipe(userId: string, vehicleId: string, action: 'like' | 'pass') {
  const v = await one<any>(`SELECT v.id, v.store_id ${FROM} WHERE v.id = $1 AND ${LISTED}`, [vehicleId]);
  if (!v) throw notFound('Anúncio não encontrado ou indisponível');
  await query(`INSERT INTO interest_events (user_id, type, vehicle_id, store_id) VALUES ($1,$2,$3,$4)`,
    [userId, action === 'like' ? 'swipe_like' : 'swipe_pass', vehicleId, v.store_id]);
  if (action === 'like') await addFavorite(userId, vehicleId);
}

export async function share(userId: string | undefined, vehicleId: string) {
  const v = await one<any>(`SELECT v.id, v.store_id ${FROM} WHERE v.id = $1 AND ${LISTED}`, [vehicleId]);
  if (!v) throw notFound('Anúncio não encontrado ou indisponível');
  if (userId) await query(`INSERT INTO interest_events (user_id, type, vehicle_id, store_id) VALUES ($1,'share',$2,$3)`, [userId, vehicleId, v.store_id]);
}

export async function history(userId: string, type?: string) {
  const params: unknown[] = [userId];
  let where = 'e.user_id = $1';
  if (type) { params.push(type); where += ` AND e.type = $2`; }
  const rows = await query<any>(
    `SELECT e.id, e.type, e.data, e.created_at, e.vehicle_id, e.store_id,
            v.brand, v.model, v.version, v.model_year, v.price_cents, s.name AS store_name,
            (SELECT url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.position LIMIT 1) AS cover_url
       FROM interest_events e LEFT JOIN vehicles v ON v.id = e.vehicle_id LEFT JOIN stores s ON s.id = coalesce(e.store_id, v.store_id)
      WHERE ${where} ORDER BY e.created_at DESC LIMIT 150`, params);
  return rows.map((r) => ({
    id: r.id, type: r.type, createdAt: r.created_at, data: r.data,
    vehicle: r.vehicle_id && r.brand ? { id: r.vehicle_id, title: `${r.brand} ${r.model}${r.version ? ' ' + r.version : ''} ${r.model_year}`, priceCents: r.price_cents, coverUrl: r.cover_url } : null,
    storeName: r.store_name,
  }));
}

// ---------- Lojas que o comprador acompanha ----------

export async function follow(userId: string, storeId: string, shareProfile: boolean) {
  const s = await one('SELECT 1 FROM stores WHERE id = $1 AND status = $2', [storeId, 'active']).catch(() => null);
  if (!s) throw notFound('Loja não encontrada');
  await query(
    `INSERT INTO store_follows (user_id, store_id, share_profile) VALUES ($1,$2,$3)
     ON CONFLICT (user_id, store_id) DO UPDATE SET share_profile = EXCLUDED.share_profile`, [userId, storeId, shareProfile]);
}
export async function unfollow(userId: string, storeId: string) {
  await query('DELETE FROM store_follows WHERE user_id = $1 AND store_id = $2', [userId, storeId]);
}
export async function listFollowing(userId: string) {
  const rows = await query<any>(
    `SELECT s.id, s.name, s.slug, s.city, s.state, s.logo_url, f.share_profile,
            (SELECT count(*)::int FROM vehicles v WHERE v.store_id = s.id AND v.status IN ('published','reserved')) AS vehicles
       FROM store_follows f JOIN stores s ON s.id = f.store_id WHERE f.user_id = $1 ORDER BY f.created_at DESC`, [userId]);
  return rows.map((r) => ({ id: r.id, name: r.name, slug: r.slug, city: r.city, state: r.state, logoUrl: r.logo_url, shareProfile: r.share_profile, vehiclesCount: r.vehicles }));
}

// ---------- Solicitação de contato: comprador → lead + conversa ----------

export const contactSchema = z.object({
  message: z.string().trim().max(1000).optional(),
  source: z.enum(SOURCES).refine((s) => s !== 'manual', 'Origem inválida').default('contact_request'),
  phone: z.string().trim().max(30).optional(),
});

export async function requestContact(userId: string, vehicleId: string, input: z.infer<typeof contactSchema>, ip?: string) {
  const v = await one<any>(`SELECT v.*, s.name AS store_name ${FROM} WHERE v.id = $1 AND ${LISTED}`, [vehicleId])
    .catch((e) => { if (e?.code === '22P02') return null; throw e; });
  if (!v) throw notFound('Anúncio não encontrado ou indisponível');
  const buyer = await one<any>('SELECT id, name, phone, email FROM users WHERE id = $1', [userId]);
  const own = await one('SELECT 1 FROM store_members WHERE store_id = $1 AND user_id = $2 AND status = $3', [v.store_id, userId, 'active']);
  if (own) throw conflict('Você faz parte da equipe desta loja e não pode solicitar contato no próprio anúncio');
  if (input.phone && !buyer.phone) {
    await query('UPDATE users SET phone = $2 WHERE id = $1', [userId, input.phone]);
    buyer.phone = input.phone;
  }

  const out = await withTransaction(async (db) => {
    const { lead, created } = await createFromBuyer(buyer, v, input.source, db);
    const conv = await ensureConversation({ storeId: v.store_id, buyerId: userId, vehicleId: v.id, leadId: lead.id }, db);
    await query(`INSERT INTO interest_events (user_id, type, vehicle_id, store_id, data) VALUES ($1,'contact',$2,$3,$4)`,
      [userId, v.id, v.store_id, JSON.stringify({ source: input.source })], db);
    await audit({ actorId: userId, storeId: v.store_id, action: 'lead.buyer_contact', entityType: 'lead', entityId: lead.id, ip }, db);
    return { leadId: lead.id, leadCreated: created, conversationId: conv.id };
  });
  const text = input.message || `Olá! Tenho interesse no ${v.brand} ${v.model} ${v.model_year}. Podemos conversar?`;
  await postMessage(out.conversationId, { kind: 'buyer', userId }, text);
  return out;
}

export const reportSchema = z.object({
  vehicleId: z.string().uuid(),
  reason: z.enum(['fraud', 'wrong_info', 'inappropriate', 'sold', 'other']),
  details: z.string().trim().max(1000).optional(),
});

export async function reportListing(userId: string, input: z.infer<typeof reportSchema>) {
  const v = await one<any>('SELECT id, store_id FROM vehicles WHERE id = $1', [input.vehicleId]);
  if (!v) throw notFound('Anúncio não encontrado');
  await query(`INSERT INTO reports (reporter_id, vehicle_id, store_id, reason, details) VALUES ($1,$2,$3,$4,$5)`,
    [userId, v.id, v.store_id, input.reason, input.details ?? null]);
  await notifyStore(v.store_id, { type: 'listing_reported', title: 'Anúncio denunciado', body: 'Um anúncio da sua loja recebeu uma denúncia e está em análise.' }, {});
}
