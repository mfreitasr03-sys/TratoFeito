/**
 * DADOS DE DEMONSTRAÇÃO — SOMENTE DESENVOLVIMENTO.
 * Tudo aqui é identificado como DEMO (e-mails @demo.tratofeito.dev, lojas "Demo ...", descrições com [DEMO],
 * imagens ilustrativas geradas). Recusa rodar em produção. Idempotente: se já existir, não duplica.
 */
import bcrypt from 'bcryptjs';
import { isProd } from '../config/env.js';
import { migrate } from './migrate.js';
import { assertNoReservedPrefix } from './reserved-prefix.js';
import { one, pool, query } from './pool.js';
import { storage } from '../shared/storage.js';
import { createCompanyAndStore } from '../modules/stores/stores.service.js';
import { createFromBuyer, move } from '../modules/leads/leads.service.js';
import { ensureConversation, postMessage } from '../modules/chat/chat.service.js';

if (isProd) { console.error('Seed bloqueado em produção.'); process.exit(1); }

const PASSWORD = 'Demo@12345';
const DOMAIN = 'demo.tratofeito.dev';

async function user(name: string, local: string, extra: { admin?: boolean; city?: string; state?: string } = {}) {
  const email = `${local}@${DOMAIN}`;
  const found = await one<any>('SELECT * FROM users WHERE lower(email) = $1', [email]);
  if (found) return found;
  const u = await one<any>(
    `INSERT INTO users (email, password_hash, name, phone, city, state, is_platform_admin, lgpd_consent_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now()) RETURNING *`,
    [email, await bcrypt.hash(PASSWORD, 10), name, '(11) 90000-0000', extra.city ?? null, extra.state ?? null, extra.admin ?? false]);
  await query('INSERT INTO buyer_profiles (user_id) VALUES ($1)', [u.id]);
  return u;
}

function art(kind: 'car' | 'motorcycle', color: string, label: string, variant: number) {
  const hue = ['#0B3A82', '#12306A', '#0E7C4A', '#7A1F2B'][variant % 4];
  const body = kind === 'car'
    ? `<path d="M80 330h40q10-60 70-60t60 60h270q10-60 70-60t60 60h50q20 0 20-25l-5-35q-5-25-35-30l-70-15-70-65q-15-15-40-15H330q-30 0-50 15l-65 65-95 15q-30 5-35 30l-5 30q0 25 20 25z" fill="${color}" stroke="#0007" stroke-width="4"/>
       <path d="M235 232l55-55q10-10 30-10h90v65zM425 232v-65h80q15 0 25 10l50 55z" fill="#cfe3f7" opacity=".9"/>
       <circle cx="190" cy="330" r="50" fill="#111"/><circle cx="190" cy="330" r="24" fill="#bbb"/>
       <circle cx="590" cy="330" r="50" fill="#111"/><circle cx="590" cy="330" r="24" fill="#bbb"/>`
    : `<circle cx="200" cy="340" r="62" fill="none" stroke="#111" stroke-width="18"/><circle cx="600" cy="340" r="62" fill="none" stroke="#111" stroke-width="18"/>
       <path d="M200 340l120-110h160l60 50-90 60z" fill="${color}" stroke="#0007" stroke-width="4"/>
       <path d="M300 215q60-50 130-20l30 25-110 20z" fill="#222"/><path d="M480 230l95-60 35 15-50 80z" fill="#444"/>
       <circle cx="600" cy="340" r="14" fill="#bbb"/><circle cx="200" cy="340" r="14" fill="#bbb"/>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="${variant % 2 ? 1 : 0.4}"><stop offset="0" stop-color="${hue}"/><stop offset="1" stop-color="#e8eef8"/></linearGradient></defs>
    <rect width="800" height="500" fill="url(#g)"/><ellipse cx="400" cy="400" rx="300" ry="22" fill="#0003"/>${body}
    <text x="24" y="40" font-family="Arial" font-size="22" font-weight="700" fill="#fff" opacity=".9">${label}</text>
    <text x="776" y="484" text-anchor="end" font-family="Arial" font-size="18" fill="#0a2a5e" opacity=".7">IMAGEM ILUSTRATIVA · DEMO</text></svg>`);
}

const COLORS: Record<string, string> = { Branco: '#f4f4f4', Preto: '#1b1b1b', Prata: '#b9bec6', Vermelho: '#c0282d', Azul: '#1f4fa8', Cinza: '#6b7280', Verde: '#1f7a4d' };
type Seed = [cat: 'car' | 'motorcycle', brand: string, model: string, version: string, my: number, km: number, fuel: string, trans: string, engine: string, color: string, price: number, feats: string[]];
const STOCK_A: Seed[] = [
  ['car', 'Toyota', 'Corolla', 'XEi 2.0', 2022, 38000, 'flex', 'cvt', '2.0 16V', 'Prata', 139900, ['Ar-condicionado', 'Direção elétrica', 'Câmera de ré', 'Central multimídia']],
  ['car', 'Honda', 'Civic', 'EXL 2.0', 2020, 61000, 'flex', 'cvt', '2.0 16V', 'Preto', 119900, ['Banco de couro', 'Teto solar', 'Sensor de estacionamento']],
  ['car', 'Volkswagen', 'T-Cross', 'Highline 250 TSI', 2023, 21000, 'flex', 'automatic', '1.4 TSI', 'Branco', 144900, ['Ar-condicionado', 'Central multimídia', 'Controle de cruzeiro']],
  ['car', 'Fiat', 'Argo', 'Drive 1.0', 2021, 44000, 'flex', 'manual', '1.0 firefly', 'Vermelho', 62900, ['Ar-condicionado', 'Direção elétrica']],
  ['car', 'Chevrolet', 'Onix', 'LT 1.0 Turbo', 2022, 32000, 'flex', 'automatic', '1.0 turbo', 'Cinza', 79900, ['Central multimídia', 'Câmera de ré']],
  ['car', 'Jeep', 'Compass', 'Longitude 1.3 T270', 2022, 29000, 'flex', 'automatic', '1.3 turbo', 'Azul', 169900, ['Banco de couro', 'Teto solar', 'Controle de cruzeiro']],
  ['car', 'Hyundai', 'HB20', 'Comfort 1.0', 2019, 70000, 'flex', 'manual', '1.0 12V', 'Branco', 54900, ['Ar-condicionado']],
  ['car', 'Toyota', 'Hilux', 'SRX 2.8 Diesel 4x4', 2021, 56000, 'diesel', 'automatic', '2.8 turbo diesel', 'Preto', 259900, ['Tração 4x4', 'Banco de couro', 'Câmera de ré']],
  ['motorcycle', 'Honda', 'CG 160', 'Titan', 2022, 14000, 'flex', 'manual', '160cc', 'Vermelho', 14900, ['Partida elétrica']],
  ['motorcycle', 'Yamaha', 'MT-03', 'ABS', 2021, 9500, 'gasoline', 'manual', '321cc', 'Azul', 28900, ['ABS', 'Painel digital']],
];
const STOCK_B: Seed[] = [
  ['car', 'Toyota', 'Corolla Cross', 'XRE 2.0', 2023, 18000, 'flex', 'cvt', '2.0 16V', 'Cinza', 169900, ['Ar-condicionado', 'Central multimídia', 'Sensor de estacionamento']],
  ['car', 'Honda', 'HR-V', 'EXL 1.8', 2021, 47000, 'flex', 'cvt', '1.8 16V', 'Prata', 124900, ['Banco de couro', 'Câmera de ré']],
  ['car', 'Volkswagen', 'Polo', 'Highline 200 TSI', 2022, 27000, 'flex', 'automatic', '1.0 TSI', 'Branco', 89900, ['Central multimídia', 'Controle de cruzeiro']],
  ['car', 'Fiat', 'Toro', 'Volcano 2.0 Diesel', 2021, 65000, 'diesel', 'automatic', '2.0 turbo diesel', 'Vermelho', 144900, ['Tração 4x4', 'Banco de couro']],
  ['car', 'Chevrolet', 'Tracker', 'Premier 1.2 Turbo', 2023, 15000, 'flex', 'automatic', '1.2 turbo', 'Preto', 134900, ['Teto solar', 'Central multimídia']],
  ['car', 'Renault', 'Kwid', 'Zen 1.0', 2022, 25000, 'flex', 'manual', '1.0 12V', 'Branco', 44900, ['Ar-condicionado']],
  ['car', 'BYD', 'Dolphin', 'GS', 2024, 9000, 'electric', 'automatic', 'Elétrico', 'Azul', 149900, ['Central multimídia', 'Câmera de ré', 'Controle de cruzeiro']],
  ['motorcycle', 'Honda', 'CB 500F', 'ABS', 2020, 18000, 'gasoline', 'manual', '471cc', 'Cinza', 32900, ['ABS']],
  ['motorcycle', 'BMW', 'G 310 GS', '', 2022, 7000, 'gasoline', 'manual', '313cc', 'Branco', 36900, ['ABS', 'Painel digital']],
  ['motorcycle', 'Honda', 'Biz 125', 'ES', 2023, 4500, 'flex', 'automatic', '125cc', 'Preto', 12900, ['Partida elétrica']],
];

async function addStock(storeId: string, userId: string, city: string, state: string, stock: Seed[]) {
  let i = 0;
  for (const [cat, brand, model, version, my, km, fuel, trans, engine, color, price, feats] of stock) {
    const v = await one<any>(
      `INSERT INTO vehicles (store_id, created_by, category, brand, model, version, manufacture_year, model_year, mileage, fuel, transmission, engine,
         color, price_cents, description, features, city, state, status, published_at, views_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'published', now() - ($19 || ' hours')::interval, $20) RETURNING id`,
      [storeId, userId, cat, brand, model, version || null, my - 1, my, km, fuel, trans, engine, color, price * 100,
        `[DEMO] ${brand} ${model} ${version}`.trim() + '. Anúncio de demonstração para desenvolvimento.', feats, city, state, String(i * 7 + 1), 20 + i * 9]);
    for (let p = 0; p < 2; p++) {
      const saved = await storage.save(art(cat, COLORS[color] ?? '#888', `${brand} ${model}`, i + p), 'svg', 'demo');
      await query('INSERT INTO vehicle_photos (vehicle_id, url, storage_key, position, is_primary) VALUES ($1,$2,$3,$4,$5)', [v.id, saved.url, saved.key, p, p === 0]);
    }
    await query(`INSERT INTO vehicle_events (vehicle_id, store_id, actor_id, type, data) VALUES ($1,$2,$3,'created','{}')`, [v.id, storeId, userId]);
    i++;
  }
}

async function main() {
  await assertNoReservedPrefix(pool); // S0.2: antes da primeira escrita
  await migrate();
  if (await one(`SELECT 1 FROM users WHERE lower(email) = $1`, [`dono.rio@${DOMAIN}`])) {
    console.log('Dados DEMO já existem. Nada a fazer.');
    return;
  }

  // Planos (configuração, editável pelo administrador)
  await query(`INSERT INTO plans (code, name, description, price_cents, max_vehicles, max_members, max_photos_per_vehicle, features) VALUES
    ('start','Start','[DEMO] Para quem está começando',0,10,2,8,'["Estoque e leads","Chat com compradores"]'),
    ('pro','Pro','[DEMO] Para lojas em crescimento',29900,60,6,20,'["Tudo do Start","Relatórios e exportação","Assistente de IA"]'),
    ('rede','Rede','[DEMO] Para grupos e multimarcas',79900,null,null,30,'["Tudo do Pro","Usuários ilimitados"]')
    ON CONFLICT (code) DO NOTHING`);

  const admin = await user('Admin Demo', `admin`, { admin: true });
  const ownerA = await user('Ricardo Mendes (Demo)', 'dono.rio', { city: 'Rio de Janeiro', state: 'RJ' });
  const mgrA = await user('Camila Rocha (Demo)', 'gerente.rio', { city: 'Rio de Janeiro', state: 'RJ' });
  const sellerA = await user('Bruno Alves (Demo)', 'vendedor.rio', { city: 'Rio de Janeiro', state: 'RJ' });
  const ownerB = await user('Fernanda Lima (Demo)', 'dono.sp', { city: 'São Paulo', state: 'SP' });
  const buyer1 = await user('Marina Souza (Demo)', 'comprador1', { city: 'Rio de Janeiro', state: 'RJ' });
  const buyer2 = await user('Paulo Dias (Demo)', 'comprador2', { city: 'São Paulo', state: 'SP' });
  const buyer3 = await user('Julia Prado (Demo)', 'comprador3', { city: 'Niterói', state: 'RJ' });

  const a = await createCompanyAndStore(ownerA.id, { companyName: 'Demo Motors Ltda', storeName: 'Demo Motors Rio', description: '[DEMO] Loja de demonstração — Rio de Janeiro', city: 'Rio de Janeiro', state: 'RJ', phone: '(21) 3000-0000', whatsapp: '(21) 90000-0000' } as any);
  const b = await createCompanyAndStore(ownerB.id, { companyName: 'Demo Veículos SP Ltda', storeName: 'Demo Veículos São Paulo', description: '[DEMO] Loja de demonstração — São Paulo', city: 'São Paulo', state: 'SP', phone: '(11) 3000-0000', whatsapp: '(11) 90000-0000' } as any);
  await query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1,$2,'manager'),($1,$3,'seller')`, [a.store.id, mgrA.id, sellerA.id]);
  const planPro = await one<any>(`SELECT id FROM plans WHERE code = 'pro'`);
  await query(`INSERT INTO subscriptions (store_id, plan_id, status, current_period_end) VALUES ($1,$2,'active', now() + interval '30 days'), ($3,$2,'active', now() + interval '30 days')`, [a.store.id, planPro.id, b.store.id]);

  await addStock(a.store.id, ownerA.id, 'Rio de Janeiro', 'RJ', STOCK_A);
  await addStock(b.store.id, ownerB.id, 'São Paulo', 'SP', STOCK_B);

  // Interesses e leads reais, criados pelos mesmos serviços usados pela aplicação
  const vs = await query<any>(`SELECT id, store_id, brand, model FROM vehicles WHERE store_id = $1 ORDER BY created_at`, [a.store.id]);
  for (const [buyer, v, src] of [[buyer1, vs[0], 'contact_request'], [buyer2, vs[1], 'feed'], [buyer3, vs[2], 'favorites'], [buyer1, vs[7], 'search']] as const) {
    const { lead } = await createFromBuyer(buyer, v, src as any);
    const conv = await ensureConversation({ storeId: a.store.id, buyerId: buyer.id, vehicleId: v.id, leadId: lead.id });
    await postMessage(conv.id, { kind: 'buyer', userId: buyer.id }, `Olá! Tenho interesse no ${v.brand} ${v.model}. Aceita troca?`);
    await query('INSERT INTO favorites (user_id, vehicle_id, price_at_favorite_cents) SELECT $1, $2, price_cents FROM vehicles WHERE id = $2 ON CONFLICT DO NOTHING', [buyer.id, v.id]);
  }
  const leads = await query<any>('SELECT id FROM leads WHERE store_id = $1 ORDER BY created_at', [a.store.id]);
  await query('UPDATE leads SET assigned_to = $2 WHERE id = $1', [leads[0].id, sellerA.id]);
  await move(a.store.id, { id: sellerA.id, role: 'seller' }, leads[0].id, { stage: 'negotiation' } as any);
  await move(a.store.id, { id: mgrA.id, role: 'manager' }, leads[1].id, { stage: 'first_contact' } as any);
  await move(a.store.id, { id: mgrA.id, role: 'manager' }, leads[3].id, { stage: 'lost', lostReason: 'Comprou em outra loja' } as any);
  await query(`INSERT INTO store_follows (user_id, store_id, share_profile) VALUES ($1,$2,true),($3,$2,false)`, [buyer1.id, a.store.id, buyer3.id]);
  await query(`UPDATE buyer_profiles SET preferred_brands = '{Toyota,Honda}', preferred_categories = '{car}', price_max_cents = 15000000 WHERE user_id = $1`, [buyer1.id]);

  console.log(`\nSeed DEMO concluído. Senha de todos os usuários: ${PASSWORD}\n  admin@${DOMAIN} (plataforma) · dono.rio@ · gerente.rio@ · vendedor.rio@ · dono.sp@ · comprador1@ ... comprador3@ (${DOMAIN})`);
  void admin;
}

main().then(() => pool.end()).catch((e) => { console.error(e); process.exit(1); });
