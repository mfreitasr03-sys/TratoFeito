import crypto from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';

export const app = createApp();
export const api = () => request(app);
let n = 0;
export const uniq = (p = 'u') => `${p}${Date.now().toString(36)}${(n++).toString(36)}`;

export interface Session { id: string; email: string; token: string; refresh: string }

export async function register(name = 'Pessoa Teste'): Promise<Session> {
  const email = `${uniq('user')}@teste.dev`;
  const res = await api().post('/api/auth/register').send({ name, email, password: 'Senha@1234', acceptTerms: true });
  if (res.status !== 201) throw new Error('register falhou: ' + JSON.stringify(res.body));
  return { id: res.body.user.id, email, token: res.body.accessToken, refresh: res.body.refreshToken };
}

export const auth = (s: Session, storeId?: string) => ({ Authorization: `Bearer ${s.token}`, ...(storeId ? { 'X-Store-Id': storeId } : {}) });

export async function makeStore(owner: Session, name = uniq('Loja')) {
  const res = await api().post('/api/stores').set(auth(owner)).send({ companyName: `${name} Ltda`, storeName: name, city: 'Rio de Janeiro', state: 'RJ' });
  if (res.status !== 201) throw new Error('store falhou: ' + JSON.stringify(res.body));
  return res.body.store.id as string;
}

/** PNG 1x1 válido (magic bytes reais) para testar o upload. */
export const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

export const carBody = (over: Record<string, unknown> = {}) => ({
  category: 'car', brand: 'Toyota', model: 'Corolla', version: 'XEi', manufactureYear: 2021, modelYear: 2022, mileage: 30000,
  fuel: 'flex', transmission: 'automatic', priceCents: 12000000, features: ['Ar-condicionado'], ...over,
});

export async function publishVehicle(owner: Session, storeId: string, over: Record<string, unknown> = {}) {
  const c = await api().post('/api/inventory/vehicles').set(auth(owner, storeId)).send(carBody(over));
  if (c.status !== 201) throw new Error('vehicle falhou: ' + JSON.stringify(c.body));
  const id = c.body.vehicle.id as string;
  const up = await api().post(`/api/inventory/vehicles/${id}/photos`).set(auth(owner, storeId)).attach('photos', PNG_1X1, 'foto.png');
  if (up.status !== 201) throw new Error('foto falhou: ' + JSON.stringify(up.body));
  const s = await api().post(`/api/inventory/vehicles/${id}/status`).set(auth(owner, storeId)).send({ status: 'published' });
  if (s.status !== 200) throw new Error('publish falhou: ' + JSON.stringify(s.body));
  return id;
}

export async function addMember(storeId: string, userId: string, role: 'manager' | 'seller') {
  await pool.query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1,$2,$3)`, [storeId, userId, role]);
}
export async function makePlatformAdmin(userId: string) {
  await pool.query('UPDATE users SET is_platform_admin = true WHERE id = $1', [userId]);
}

/** Fonte de mercado SINTÉTICA para testes (parceiro com termos aprovados; uso configurável). */
export async function makeMarketSource(over: { aggregate?: boolean; display?: boolean; kind?: 'partner_feed' | 'api_provider' | 'internal' } = {}) {
  const code = `t-${uniq('s')}`.slice(0, 38);
  const r = await pool.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1,$1,$2,'approved','contrato de teste',$3,false) RETURNING id`,
    [code, over.kind ?? 'partner_feed', JSON.stringify({ store: true, display: over.display ?? true, aggregate: over.aggregate ?? true, redistribute: false })]);
  return { id: r.rows[0].id as string, code };
}

/** Anúncios sintéticos de mercado (só para testes). Devolve os ids na ordem dos preços. */
export async function seedMarketListings(sourceId: string, brandKey: string, modelKey: string, prices: number[], o: { state?: string; modelYear?: number; mileage?: number; firstSeenHoursAgo?: number } = {}) {
  const ids: string[] = [];
  for (const [i, p] of prices.entries()) {
    const r = await pool.query(
      `INSERT INTO market_listings (source_id, external_id, category, brand_key, model_key, brand, model, manufacture_year, model_year, mileage, state, price_cents,
         fingerprint, first_seen_at)
       VALUES ($1,$2,'car',$3,$4,$3,$4,$5,$6,$7,$8,$9,$10, now() - ($11 || ' hours')::interval) RETURNING id`,
      [sourceId, `${brandKey}-${modelKey}-${i}-${crypto.randomUUID()}`, brandKey, modelKey, (o.modelYear ?? 2021) - 1, o.modelYear ?? 2021, o.mileage ?? 40000, o.state ?? 'RJ', p, crypto.randomUUID(), String(o.firstSeenHoursAgo ?? 100)]);
    ids.push(r.rows[0].id);
  }
  await pool.query(`INSERT INTO vehicle_catalog (category, brand_key, model_key, brand, model) VALUES ('car',$1,$2,$1,$2) ON CONFLICT DO NOTHING`, [brandKey, modelKey]);
  return ids;
}
