import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { runSource } from '../src/modules/market-radar/ingestion.service.js';
import { segmentStats } from '../src/modules/market-radar/queries.js';
import { SETTING_DEFAULTS, type MarketSettings } from '../src/modules/market-radar/settings.js';
import { snapshotAggregates } from '../src/modules/market-radar/snapshot.js';
import { confidenceOf, pctChange, positionOf, quantile, trimOutliers } from '../src/modules/market-radar/stats.js';
import { addMember, api, auth, makePlatformAdmin, makeStore, publishVehicle, register, uniq, type Session } from './helpers.js';

// Todos os anúncios abaixo são SINTÉTICOS e existem só nestes testes.
const S: MarketSettings = { ...SETTING_DEFAULTS };
const tag = () => uniq('m').toLowerCase();

async function makeSource(over: { aggregate?: boolean; terms?: string } = {}) {
  const code = `t-${uniq('r')}`.slice(0, 38);
  const r = await pool.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1,$1,'partner_feed',$2,'contrato de teste',$3,false) RETURNING id`,
    [code, over.terms ?? 'approved', JSON.stringify({ store: true, display: true, aggregate: over.aggregate ?? true, redistribute: false })]);
  return { id: r.rows[0].id as string, code };
}

async function seed(sourceId: string, brand: string, model: string, prices: number[], o: { state?: string | null; modelYear?: number; status?: string; daysAgo?: number; group?: string; mileage?: number } = {}) {
  const ids: string[] = [];
  for (const [i, p] of prices.entries()) {
    const r = await pool.query(
      `INSERT INTO market_listings (source_id, external_id, category, brand_key, model_key, brand, model, manufacture_year, model_year, mileage, state, price_cents,
         observed_status, fingerprint, duplicate_group_id, last_seen_at)
       VALUES ($1,$2,'car',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now() - ($15 || ' days')::interval) RETURNING id`,
      [sourceId, `${brand}-${model}-${i}-${crypto.randomUUID()}`, brand, model, brand, model, (o.modelYear ?? 2021) - 1, o.modelYear ?? 2021, o.mileage ?? 40000,
        o.state === undefined ? 'RJ' : o.state, p, o.status ?? 'observed', crypto.randomUUID(), o.group ?? null, String(o.daysAgo ?? 0)]);
    ids.push(r.rows[0].id);
  }
  await pool.query(`INSERT INTO vehicle_catalog (category, brand_key, model_key, brand, model) VALUES ('car',$1,$2,$1,$2) ON CONFLICT DO NOTHING`, [brand, model]);
  return ids;
}
const spread = (center: number, n: number, step = 10_000) => Array.from({ length: n }, (_, i) => center + (i - Math.floor(n / 2)) * step);

describe('estatística (funções puras)', () => {
  it('quantil com interpolação linear, outliers de Tukey, posição e variação', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([1, 2, 3, 4], 0.25)).toBe(1.75);
    expect(quantile([], 0.5)).toBeNull();
    const t = trimOutliers([10, 11, 12, 13, 14, 15, 16, 17, 500], 1.5, 8);
    expect(t.excluded).toBe(1);
    expect(trimOutliers([10, 500, 11], 1.5, 8)).toMatchObject({ excluded: 0 }); // amostra pequena: não remove
    expect(positionOf(90, { p25Cents: 100, p75Cents: 200 })).toBe('below_band');
    expect(positionOf(150, { p25Cents: 100, p75Cents: 200 })).toBe('within_band');
    expect(positionOf(250, { p25Cents: 100, p75Cents: 200 })).toBe('above_band');
    expect(pctChange(1000, 1100)).toBe(10);
    expect(pctChange(0, 5)).toBeNull();
  });

  it('confiabilidade: insuficiente abaixo do mínimo; fonte única limita a "média"; dados velhos e dispersos rebaixam', () => {
    const fresh = new Date();
    const base = { n: 40, sourceCount: 2, lastSeenAt: fresh, p25: 95, p75: 105, median: 100 };
    expect(confidenceOf({ ...base, n: 9 }, S).level).toBe('insufficient');
    expect(confidenceOf(base, S).level).toBe('high');
    const single = confidenceOf({ ...base, sourceCount: 1 }, S);
    expect(single.level).toBe('medium');
    expect(single.reasons.join(' ')).toContain('fonte única');
    expect(confidenceOf({ ...base, n: 12, lastSeenAt: new Date(Date.now() - 40 * 86_400_000), p25: 50, p75: 150, sourceCount: 1 }, S).level).toBe('low');
  });
});

describe('cálculo de segmentos (SQL)', () => {
  it('SQL = referência em JS (quantis + remoção de extremos) e só conta anúncios elegíveis, sem duplicados', async () => {
    const m = tag(); const src = await makeSource();
    const prices = [...spread(5_000_000, 14), 90_000_000]; // 14 coesos + 1 valor absurdo
    await seed(src.id, 'brand-sql', m, prices);
    const [row] = await segmentStats('all', { category: 'car', brandKey: 'brand-sql', modelKey: m }, S);
    const ref = trimOutliers(prices, S.outlierFence, S.outlierMinN);
    expect(ref.excluded).toBe(1);
    expect(row).toMatchObject({ n: ref.kept.length, excluded: 1, min: ref.kept[0], max: ref.kept.at(-1) });
    expect(row.median).toBe(Math.round(quantile(ref.kept, 0.5)!));
    expect(row.p25).toBe(Math.round(quantile(ref.kept, 0.25)!));
    expect(row.p75).toBe(Math.round(quantile(ref.kept, 0.75)!));

    // inelegíveis: fonte sem uso agregado, fonte restrita, anúncio não observado
    const noAgg = await makeSource({ aggregate: false }); const restricted = await makeSource({ terms: 'restricted' });
    await seed(noAgg.id, 'brand-sql', m, [1_000, 2_000]); await seed(restricted.id, 'brand-sql', m, [3_000]);
    await seed(src.id, 'brand-sql', m, [4_000], { status: 'not_seen' });
    // 3 prováveis duplicados do mesmo grupo contam 1
    const g = crypto.randomUUID(); const dm = tag();
    await seed(src.id, 'brand-sql', dm, [7_000_000, 7_000_000, 7_000_000], { group: g });
    expect((await segmentStats('all', { category: 'car', brandKey: 'brand-sql', modelKey: m }, S))[0].n).toBe(ref.kept.length);
    expect((await segmentStats('all', { category: 'car', brandKey: 'brand-sql', modelKey: dm }, S))[0].n).toBe(1);
  });
});

describe('API do Radar (lojista)', () => {
  let owner: Session; let storeId: string; let seller: Session;
  beforeAll(async () => {
    owner = await register(); storeId = await makeStore(owner);
    seller = await register(); await addMember(storeId, seller.id, 'seller');
  });

  it('exige login e vínculo com loja; qualquer papel de loja vê; resposta não carrega dado de loja', async () => {
    expect((await api().get('/api/radar/overview')).status).toBe(401);
    const stranger = await register();
    expect((await api().get('/api/radar/overview').set(auth(stranger))).status).toBeGreaterThanOrEqual(400);
    const ok = await api().get('/api/radar/overview').set(auth(seller, storeId));
    expect(ok.status).toBe(200);
    const body = JSON.stringify(ok.body);
    expect(body).not.toContain(storeId);
    expect(body).not.toMatch(/store_id|storeId|seller_id|phone|email/i);
  });

  it('amostra insuficiente: sem faixa de preço, com explicação, fonte, período e região', async () => {
    const m = tag(); const src = await makeSource();
    await seed(src.id, 'brand-few', m, [5_000_000, 5_100_000, 5_200_000]);
    const r = await api().get('/api/radar/overview?limit=100').set(auth(owner, storeId));
    const h = r.body.highlights.find((x: any) => x.modelKey === m);
    expect(h.indicator.price).toBeNull();
    expect(h.indicator.confidence.level).toBe('insufficient');
    expect(h.indicator.message).toMatch(/insuficiente/i);
    expect(h.indicator.sample).toMatchObject({ n: 3, minRequired: 10 });
    expect(h.indicator.sources).toEqual([{ code: src.code, name: src.code, kind: 'partner_feed' }]);
    expect(h.indicator.period.from).toBeTruthy();
    expect(h.indicator.region).toBe('BR');
    expect(h.variation).toMatchObject({ available: false });
  });

  it('com amostra suficiente: faixa, confiabilidade (2 fontes = alta; 1 fonte = no máximo média) e filtro por UF', async () => {
    const m = tag(); const a = await makeSource(); const b = await makeSource();
    await seed(a.id, 'brand-ok', m, spread(8_000_000, 8, 20_000)); await seed(b.id, 'brand-ok', m, spread(8_000_000, 6, 20_000));
    const two = (await api().get('/api/radar/overview?limit=100').set(auth(owner, storeId))).body.highlights.find((x: any) => x.modelKey === m);
    expect(two.indicator.sample.observed).toBe(14);
    expect(two.indicator.confidence.level).toBe('high');
    expect(two.indicator.price.medianCents).toBeGreaterThan(7_000_000);
    expect(two.indicator.sources).toHaveLength(2);

    const m2 = tag(); const c = await makeSource();
    await seed(c.id, 'brand-ok', m2, spread(8_000_000, 14, 20_000), { state: 'SP' });
    const rj = (await api().get('/api/radar/overview?limit=100&state=RJ').set(auth(owner, storeId))).body.highlights.map((x: any) => x.modelKey);
    const sp = await api().get('/api/radar/overview?limit=100&state=sp').set(auth(owner, storeId));
    expect(rj).not.toContain(m2);
    const h = sp.body.highlights.find((x: any) => x.modelKey === m2);
    expect(h.indicator.region).toBe('SP');
    expect(h.indicator.confidence.level).toBe('medium'); // fonte única
    expect((await api().get('/api/radar/overview?state=XYZ').set(auth(owner, storeId))).status).toBe(400);
  });

  it('comparativo: faixa por ano-modelo, posição do preço informado e 404 para modelo desconhecido', async () => {
    const m = tag(); const src = await makeSource();
    await seed(src.id, 'brandcmp', m, spread(6_000_000, 12, 10_000), { modelYear: 2022 });
    await seed(src.id, 'brandcmp', m, spread(5_000_000, 3, 10_000), { modelYear: 2019 });
    const url = (extra = '') => `/api/radar/compare?category=car&brandKey=brandcmp&modelKey=${m}${extra}`;
    const r = await api().get(url('&price=5000000')).set(auth(owner, storeId));
    expect(r.status).toBe(200);
    expect(r.body.indicator.sample.observed).toBe(15); // 3 anos-modelo antigos e mais baratos podem sair do cálculo como extremos: ficam declarados
    expect(r.body.indicator.sample.n + r.body.indicator.sample.excludedOutliers).toBe(15);
    expect(r.body.byModelYear.map((y: any) => y.modelYear)).toEqual([2022, 2019]);
    expect(r.body.byModelYear[0].indicator.price).toBeTruthy();
    expect(r.body.byModelYear[1].indicator.price).toBeNull(); // 3 anúncios: insuficiente
    expect(r.body.position).toMatchObject({ position: 'below_band' });
    expect(r.body.position.note).toMatch(/não é preço negociado/);
    const within = await api().get(url(`&price=${r.body.indicator.price.medianCents}`)).set(auth(owner, storeId));
    expect(within.body.position.position).toBe('within_band');
    // recorte com poucos anúncios: sem posição (não há faixa)
    const few = await api().get(url('&modelYear=2019&price=5000000')).set(auth(owner, storeId));
    expect(few.body.indicator.confidence.level).toBe('insufficient');
    expect(few.body.position).toBeNull();
    expect((await api().get('/api/radar/compare?category=car&brandKey=nao&modelKey=existe').set(auth(owner, storeId))).status).toBe(404);
    expect((await api().get('/api/radar/compare?category=car').set(auth(owner, storeId))).status).toBe(400);
  });

  it('regiões e catálogo', async () => {
    const m = tag(); const src = await makeSource();
    await seed(src.id, 'brandreg', m, spread(4_000_000, 11, 10_000), { state: 'RJ' });
    await seed(src.id, 'brandreg', m, spread(4_200_000, 3, 10_000), { state: 'MG' });
    await seed(src.id, 'brandreg', m, [4_000_000], { state: null });
    const r = await api().get(`/api/radar/regions?category=car&brandKey=brandreg&modelKey=${m}`).set(auth(owner, storeId));
    const by = Object.fromEntries(r.body.regions.map((x: any) => [x.state, x]));
    expect(by.RJ.indicator.price).toBeTruthy();
    expect(by.MG.indicator.price).toBeNull();
    expect(Object.keys(by)).not.toContain('null');
    expect(r.body.national.sample.observed).toBe(15);
    const cat = await api().get('/api/radar/catalog?category=car').set(auth(owner, storeId));
    const brand = cat.body.brands.find((b: any) => b.brandKey === 'brandreg');
    expect(brand.models.find((x: any) => x.modelKey === m).listings).toBe(15);
  });

  it('variação: só com histórico real e fontes ainda autorizadas; retrato diário é idempotente', async () => {
    const m = tag(); const src = await makeSource();
    await seed(src.id, 'brand-var', m, spread(10_000_000, 12, 10_000)); // mediana atual ≈ 10.000.000
    const ov = async () => (await api().get('/api/radar/overview?limit=100').set(auth(owner, storeId))).body.highlights.find((x: any) => x.modelKey === m);
    expect((await ov()).variation).toMatchObject({ available: false, reason: expect.stringContaining('sem histórico') });

    await pool.query(`INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, median_cents, p25_cents, p75_cents, min_cents, max_cents, source_ids)
      VALUES (current_date - 7, 'car', 'brand-var', $1, 'BR', 12, 9000000, 8900000, 9100000, 8800000, 9200000, ARRAY[$2]::uuid[])`, [m, src.id]);
    const v = (await ov()).variation;
    expect(v).toMatchObject({ available: true, windowDays: 7, fromCents: 9_000_000 });
    expect(v.pct).toBeGreaterThan(10); expect(v.relevant).toBe(true);

    // histórico que inclui fonte hoje não autorizada não pode ser exibido
    const bad = await makeSource({ aggregate: false });
    await pool.query("UPDATE market_aggregates SET source_ids = ARRAY[$2]::uuid[] WHERE brand_key = 'brand-var' AND model_key = $1", [m, bad.id]);
    expect((await ov()).variation).toMatchObject({ available: false, reason: expect.stringContaining('deixou de estar autorizada') });

    // retrato de hoje: grava, é idempotente, e nulifica estatística de amostra insuficiente
    const few = tag(); await seed(src.id, 'brand-var', few, [1_000_000, 1_100_000]);
    await snapshotAggregates();
    const count = async () => (await pool.query("SELECT count(*)::int AS n FROM market_aggregates WHERE snapshot_date = current_date AND brand_key = 'brand-var'")).rows[0].n;
    const first = await count();
    await snapshotAggregates();
    expect(await count()).toBe(first);
    const f = (await pool.query("SELECT median_cents, n FROM market_aggregates WHERE snapshot_date = current_date AND model_key = $1 AND region = 'BR'", [few])).rows[0];
    expect(f).toMatchObject({ median_cents: null, n: 2 });
  });

  it('interesse: só divulga com usuários distintos suficientes (privacidade) e mostra variação entre janelas', async () => {
    const vOwner = await register(); const vStore = await makeStore(vOwner);
    const brand = `Marca${tag()}`; const model = `Mod${tag()}`;
    const vehicleId = await publishVehicle(vOwner, vStore, { brand, model });
    await runSource('tratofeito');
    const bk = brand.toLowerCase(); const mk = model.toLowerCase();
    const users: Session[] = []; for (let i = 0; i < 6; i++) users.push(await register());
    const ev = (u: Session, type: string, daysAgo: number) => pool.query(
      `INSERT INTO interest_events (user_id, type, vehicle_id, created_at) VALUES ($1,$2,$3, now() - ($4 || ' days')::interval)`, [u.id, type, vehicleId, String(daysAgo)]);
    const get = async () => (await api().get(`/api/radar/compare?category=car&brandKey=${bk}&modelKey=${mk}`).set(auth(owner, storeId))).body.demand;

    for (const u of users.slice(0, 4)) await ev(u, 'view', 1);
    const hidden = await get();
    expect(hidden.available).toBe(false);
    expect(JSON.stringify(hidden)).not.toMatch(/"users":\s*\d/);
    expect(hidden.label).toMatch(/não representa a procura do mercado/);

    for (const u of users.slice(4)) await ev(u, 'view', 2);
    for (const u of users.slice(0, 3)) await ev(u, 'favorite', 1);
    for (const u of users.slice(0, 5)) await ev(u, 'view', 10); // janela anterior (7–14 dias atrás)
    const shown = await get();
    expect(shown).toMatchObject({ available: true, users: 6, previousUsers: 5, changePct: 20 });
    expect(shown.strongUsers).toBeNull(); // só 3 usuários com sinal forte: abaixo do mínimo, não divulgado
    expect(shown.usersPerListing).toBeNull(); // amostra de oferta insuficiente: sem razão
  });
});

describe('administração dos parâmetros', () => {
  afterAll(async () => { await pool.query('DELETE FROM market_settings'); });

  it('só admin; valida limites e coerência; altera o comportamento e audita', async () => {
    const admin = await register('Admin'); await makePlatformAdmin(admin.id);
    const owner = await register(); const storeId = await makeStore(owner);
    expect((await api().get('/api/admin/market/settings').set(auth(owner, storeId))).status).toBe(403);
    const cur = await api().get('/api/admin/market/settings').set(auth(admin));
    expect(cur.body.settings.minSampleForStats).toBe(10);
    expect((await api().patch('/api/admin/market/settings').set(auth(admin)).send({ minSampleForStats: 1 })).status).toBe(400);
    expect((await api().patch('/api/admin/market/settings').set(auth(admin)).send({})).status).toBe(400);
    expect((await api().patch('/api/admin/market/settings').set(auth(admin)).send({ minSampleForStats: 50, minSampleForHighConfidence: 20 })).status).toBe(400);

    const m = tag(); const src = await makeSource();
    await seed(src.id, 'brand-set', m, spread(3_000_000, 4, 10_000));
    const level = async () => (await api().get('/api/radar/overview?limit=100').set(auth(owner, storeId))).body.highlights.find((x: any) => x.modelKey === m).indicator.confidence.level;
    expect(await level()).toBe('insufficient');
    const upd = await api().patch('/api/admin/market/settings').set(auth(admin)).send({ minSampleForStats: 4, minSampleForHighConfidence: 30 });
    expect(upd.status).toBe(200);
    expect(upd.body.settings.minSampleForStats).toBe(4);
    expect(await level()).not.toBe('insufficient');
    const a = await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'market.settings_updated' AND actor_id = $1", [admin.id]);
    expect(a.rows[0].n).toBe(1);
    expect((await api().post('/api/admin/market/aggregate').set(auth(admin))).status).toBe(202);
  });
});
