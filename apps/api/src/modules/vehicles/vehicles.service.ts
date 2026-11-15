import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { notify } from '../../shared/notifications.js';
import { detectImageExt, storage } from '../../shared/storage.js';
import { assertWithinLimit } from '../billing/billing.service.js';
import { VEHICLE_SELECT, mapPhoto, mapVehicle } from './vehicle.mapper.js';

const currentYear = new Date().getFullYear();

export const vehicleSchema = z.object({
  category: z.enum(['car', 'motorcycle']),
  brand: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(80),
  version: z.string().trim().max(120).optional().nullable(),
  manufactureYear: z.number().int().min(1950).max(currentYear + 1),
  modelYear: z.number().int().min(1950).max(currentYear + 2),
  mileage: z.number().int().min(0).max(2_000_000),
  fuel: z.enum(['gasoline', 'ethanol', 'flex', 'diesel', 'electric', 'hybrid']),
  transmission: z.enum(['manual', 'automatic', 'cvt', 'automated']),
  engine: z.string().trim().max(60).optional().nullable(),
  color: z.string().trim().max(40).optional().nullable(),
  priceCents: z.number().int().positive().max(100_000_000_00),
  description: z.string().max(4000).optional().nullable(),
  features: z.array(z.string().trim().min(1).max(60)).max(40).default([]),
  city: z.string().trim().max(80).optional().nullable(),
  state: z.string().trim().length(2).toUpperCase().optional().nullable(),
});
export const vehicleUpdateSchema = vehicleSchema.partial();

export type VehicleStatus = 'draft' | 'pending' | 'published' | 'reserved' | 'sold' | 'archived';
const TRANSITIONS: Record<VehicleStatus, VehicleStatus[]> = {
  draft: ['pending', 'published', 'archived'],
  pending: ['draft', 'published', 'archived'],
  published: ['draft', 'reserved', 'sold', 'archived'],
  reserved: ['published', 'sold', 'archived'],
  sold: ['archived'],
  archived: ['draft'],
};

const COLS: Record<string, string> = {
  category: 'category', brand: 'brand', model: 'model', version: 'version', manufactureYear: 'manufacture_year',
  modelYear: 'model_year', mileage: 'mileage', fuel: 'fuel', transmission: 'transmission', engine: 'engine',
  color: 'color', priceCents: 'price_cents', description: 'description', features: 'features', city: 'city', state: 'state',
};

async function event(vehicleId: string, storeId: string, actorId: string | null, type: string, data: object = {}, db: any = undefined) {
  await query(
    'INSERT INTO vehicle_events (vehicle_id, store_id, actor_id, type, data) VALUES ($1,$2,$3,$4,$5)',
    [vehicleId, storeId, actorId, type, JSON.stringify(data)], db);
}

/** Todas as leituras B2B filtram por store_id — o isolamento entre lojas é garantido aqui. */
async function own(storeId: string, id: string) {
  const v = await one<any>('SELECT * FROM vehicles WHERE id = $1 AND store_id = $2', [id, storeId]);
  if (!v) throw notFound('Veículo não encontrado');
  return v;
}

export async function list(storeId: string, f: { status?: string; q?: string; page: number; pageSize: number }) {
  const where = ['v.store_id = $1'];
  const params: unknown[] = [storeId];
  if (f.status) { params.push(f.status); where.push(`v.status = $${params.length}`); }
  if (f.q) { params.push(`%${f.q}%`); where.push(`(v.brand || ' ' || v.model || ' ' || coalesce(v.version,'')) ILIKE $${params.length}`); }
  const total = await one<{ n: number }>(`SELECT count(*)::int AS n FROM vehicles v WHERE ${where.join(' AND ')}`, params);
  params.push(f.pageSize, (f.page - 1) * f.pageSize);
  const rows = await query(
    `SELECT ${VEHICLE_SELECT} FROM vehicles v JOIN stores s ON s.id = v.store_id
      WHERE ${where.join(' AND ')} ORDER BY v.updated_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  return { total: total?.n ?? 0, page: f.page, pageSize: f.pageSize, items: rows.map(mapVehicle) };
}

export async function get(storeId: string, id: string) {
  await own(storeId, id);
  const v = await one<any>(`SELECT ${VEHICLE_SELECT} FROM vehicles v JOIN stores s ON s.id = v.store_id WHERE v.id = $1`, [id]);
  const photos = await query('SELECT * FROM vehicle_photos WHERE vehicle_id = $1 ORDER BY position, created_at', [id]);
  return { ...mapVehicle(v), photos: photos.map(mapPhoto) };
}

export async function create(storeId: string, actorId: string, input: z.infer<typeof vehicleSchema>) {
  await assertWithinLimit(storeId, 'vehicles');
  const store = await one<any>('SELECT city, state FROM stores WHERE id = $1', [storeId]);
  const v = await one<any>(
    `INSERT INTO vehicles (store_id, created_by, category, brand, model, version, manufacture_year, model_year, mileage,
       fuel, transmission, engine, color, price_cents, description, features, city, state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
    [storeId, actorId, input.category, input.brand, input.model, input.version ?? null, input.manufactureYear, input.modelYear,
      input.mileage, input.fuel, input.transmission, input.engine ?? null, input.color ?? null, input.priceCents,
      input.description ?? null, input.features, input.city ?? store?.city ?? null, input.state ?? store?.state ?? null]);
  await event(v.id, storeId, actorId, 'created', { priceCents: input.priceCents });
  return get(storeId, v.id);
}

export async function update(storeId: string, actorId: string, id: string, input: z.infer<typeof vehicleUpdateSchema>) {
  const before = await own(storeId, id);
  const sets: string[] = [];
  const vals: unknown[] = [id];
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, col] of Object.entries(COLS)) {
    const nv = (input as any)[k];
    if (nv === undefined) continue;
    vals.push(nv);
    sets.push(`${col} = $${vals.length}`);
    const old = before[col];
    if (JSON.stringify(old) !== JSON.stringify(nv)) changes[k] = { from: old, to: nv };
  }
  if (!sets.length || !Object.keys(changes).length) return get(storeId, id);
  await withTransaction(async (db) => {
    await query(`UPDATE vehicles SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, vals, db);
    await event(id, storeId, actorId, 'updated', changes, db);
    if (changes.priceCents) {
      await event(id, storeId, actorId, 'price_changed', changes.priceCents, db);
      await audit({ actorId, storeId, action: 'vehicle.price_change', entityType: 'vehicle', entityId: id, data: changes.priceCents }, db);
    }
  });
  if (changes.priceCents && before.status === 'published') await notifyFavoriters(id, 'price_change',
    'Preço alterado', `${before.brand} ${before.model} mudou de preço.`, { from: changes.priceCents.from, to: changes.priceCents.to });
  return get(storeId, id);
}

async function notifyFavoriters(vehicleId: string, type: string, title: string, body: string, data: object) {
  const users = await query<{ user_id: string }>('SELECT user_id FROM favorites WHERE vehicle_id = $1', [vehicleId]);
  for (const u of users) await notify({ userId: u.user_id, type, title, body, data: { vehicleId, ...data } });
}

export async function changeStatus(storeId: string, actorId: string, id: string, next: VehicleStatus) {
  const v = await own(storeId, id);
  const from = v.status as VehicleStatus;
  if (from === next) return get(storeId, id);
  if (!TRANSITIONS[from]?.includes(next)) throw badRequest(`Transição de status inválida: ${from} → ${next}`);
  if (next === 'published') {
    const photos = await one<{ n: number }>('SELECT count(*)::int AS n FROM vehicle_photos WHERE vehicle_id = $1', [id]);
    if (!photos?.n) throw badRequest('Adicione ao menos uma foto antes de publicar o anúncio');
  }
  await withTransaction(async (db) => {
    await query(
      `UPDATE vehicles SET status = $2, updated_at = now(),
         published_at = CASE WHEN $2 = 'published' AND published_at IS NULL THEN now() ELSE published_at END,
         sold_at = CASE WHEN $2 = 'sold' THEN now() ELSE sold_at END
       WHERE id = $1`, [id, next], db);
    await event(id, storeId, actorId, 'status_changed', { from, to: next }, db);
    await audit({ actorId, storeId, action: 'vehicle.status', entityType: 'vehicle', entityId: id, data: { from, to: next } }, db);
  });
  // Disponibilidade sincronizada: marketplace só lista 'published'/'reserved' (ver marketplace.service).
  const leftMarketplace = from === 'published' && ['reserved', 'sold', 'archived', 'draft'].includes(next);
  if (leftMarketplace || (from === 'reserved' && ['sold', 'archived'].includes(next))) {
    await notifyFavoriters(id, 'availability_change', 'Disponibilidade alterada',
      `${v.brand} ${v.model} agora está: ${next === 'sold' ? 'vendido' : next === 'reserved' ? 'reservado' : 'indisponível'}.`, { status: next });
  }
  if (next === 'published' && !v.published_at) {
    const followers = await query<{ user_id: string }>('SELECT user_id FROM store_follows WHERE store_id = $1', [storeId]);
    const st = await one<any>('SELECT name FROM stores WHERE id = $1', [storeId]);
    for (const f of followers) await notify({ userId: f.user_id, storeId: null, type: 'store_new_vehicle',
      title: `Novidade em ${st?.name}`, body: `${v.brand} ${v.model} acabou de ser anunciado.`, data: { vehicleId: id, storeId } });
  }
  return get(storeId, id);
}

export async function remove(storeId: string, actorId: string, id: string) {
  const v = await own(storeId, id);
  if (v.status !== 'draft') throw conflict('Apenas rascunhos podem ser excluídos. Arquive o anúncio para preservar o histórico.');
  const leads = await one<{ n: number }>('SELECT count(*)::int AS n FROM leads WHERE vehicle_id = $1', [id]);
  if (leads?.n) throw conflict('Este veículo possui leads vinculados e não pode ser excluído. Arquive-o.');
  const photos = await query<{ storage_key: string }>('SELECT storage_key FROM vehicle_photos WHERE vehicle_id = $1', [id]);
  await query('DELETE FROM vehicles WHERE id = $1', [id]);
  for (const p of photos) await storage.remove(p.storage_key);
  await audit({ actorId, storeId, action: 'vehicle.delete', entityType: 'vehicle', entityId: id });
}

export async function events(storeId: string, id: string) {
  await own(storeId, id);
  const rows = await query(
    `SELECT e.*, u.name AS actor_name FROM vehicle_events e LEFT JOIN users u ON u.id = e.actor_id
      WHERE e.vehicle_id = $1 ORDER BY e.created_at DESC LIMIT 200`, [id]);
  return rows.map((e) => ({ id: e.id, type: e.type, data: e.data, actorName: e.actor_name, createdAt: e.created_at }));
}

// ---- Fotos ----

export async function addPhotos(storeId: string, actorId: string, id: string, files: { buffer: Buffer }[]) {
  await own(storeId, id);
  if (!files.length) throw badRequest('Envie ao menos uma imagem (campo "photos")');
  for (const f of files) {
    if (!detectImageExt(f.buffer)) throw badRequest('Formato de imagem não suportado. Use JPG, PNG ou WEBP.');
  }
  for (let i = 0; i < files.length; i++) await assertWithinLimit(storeId, 'photos', { vehicleId: id });
  const hasPrimary = await one('SELECT 1 FROM vehicle_photos WHERE vehicle_id = $1 AND is_primary', [id]);
  const max = await one<{ m: number }>('SELECT coalesce(max(position), -1) AS m FROM vehicle_photos WHERE vehicle_id = $1', [id]);
  let pos = (max?.m ?? -1) + 1;
  let first = !hasPrimary;
  for (const f of files) {
    const ext = detectImageExt(f.buffer)!;
    const saved = await storage.save(f.buffer, ext, `vehicles/${id}`);
    await query(
      'INSERT INTO vehicle_photos (vehicle_id, url, storage_key, position, is_primary) VALUES ($1,$2,$3,$4,$5)',
      [id, saved.url, saved.key, pos++, first]);
    first = false;
  }
  await event(id, storeId, actorId, 'photos_added', { count: files.length });
  return get(storeId, id);
}

export async function reorderPhotos(storeId: string, id: string, photoIds: string[]) {
  await own(storeId, id);
  const existing = await query<{ id: string }>('SELECT id FROM vehicle_photos WHERE vehicle_id = $1', [id]);
  const set = new Set(existing.map((p) => p.id));
  if (photoIds.length !== set.size || !photoIds.every((p) => set.has(p))) {
    throw badRequest('A lista de fotos deve conter exatamente as fotos do veículo');
  }
  await withTransaction(async (db) => {
    for (let i = 0; i < photoIds.length; i++) await query('UPDATE vehicle_photos SET position = $2 WHERE id = $1', [photoIds[i], i], db);
  });
  return get(storeId, id);
}

export async function setPrimaryPhoto(storeId: string, id: string, photoId: string) {
  await own(storeId, id);
  const p = await one('SELECT 1 FROM vehicle_photos WHERE id = $1 AND vehicle_id = $2', [photoId, id]);
  if (!p) throw notFound('Foto não encontrada');
  await withTransaction(async (db) => {
    await query('UPDATE vehicle_photos SET is_primary = false WHERE vehicle_id = $1', [id], db);
    await query('UPDATE vehicle_photos SET is_primary = true WHERE id = $1', [photoId], db);
  });
  return get(storeId, id);
}

export async function removePhoto(storeId: string, id: string, photoId: string) {
  await own(storeId, id);
  const p = await one<any>('DELETE FROM vehicle_photos WHERE id = $1 AND vehicle_id = $2 RETURNING *', [photoId, id]);
  if (!p) throw notFound('Foto não encontrada');
  await storage.remove(p.storage_key);
  if (p.is_primary) {
    await query(
      `UPDATE vehicle_photos SET is_primary = true WHERE id = (SELECT id FROM vehicle_photos WHERE vehicle_id = $1 ORDER BY position LIMIT 1)`, [id]);
  }
  return get(storeId, id);
}
