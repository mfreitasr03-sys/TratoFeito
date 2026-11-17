import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { runSource } from '../src/modules/market-radar/ingestion.service.js';
import { api, auth, makeMarketSource, makeStore, publishVehicle, register, seedMarketListings, uniq, type Session } from './helpers.js';

// Radar do estoque. Anúncios de mercado SINTÉTICOS (só nos testes); veículos criados pela API real de estoque.
const tag = () => uniq('st').toLowerCase();
const spread = (center: number, n: number, step = 50_000) => Array.from({ length: n }, (_, i) => center + (i - Math.floor(n / 2)) * step);

let owner: Session; let storeId: string; let src: { id: string };
const stock = async (s = owner, id = storeId, qs = '') => api().get(`/api/radar/stock${qs}`).set(auth(s, id));
const pub = (brand: string, model: string, over: Record<string, unknown> = {}) => publishVehicle(owner, storeId, { brand, model, ...over });
const mine = (body: any, brand: string, model: string) => body.items.filter((i: any) => i.brand === brand && i.model === model);

beforeAll(async () => { owner = await register(); storeId = await makeStore(owner); src = await makeMarketSource(); });

describe('radar do estoque', () => {
  it('compara cada veículo com a faixa do mercado: abaixo, dentro, acima e sem amostra', async () => {
    const brand = `brandstk${tag()}`; const m = `mod${tag()}`; const few = `few${tag()}`;
    await seedMarketListings(src.id, brand, m, spread(8_000_000, 14), { modelYear: 2022 });
    await seedMarketListings(src.id, brand, few, [8_000_000, 8_100_000, 8_200_000], { modelYear: 2022 });
    await pub(brand, m, { priceCents: 6_000_000 }); await pub(brand, m, { priceCents: 8_000_000 }); await pub(brand, m, { priceCents: 11_000_000 }); await pub(brand, few, { priceCents: 8_000_000 });
    const body = (await stock()).body;
    const v = mine(body, brand, m).sort((a: any, b: any) => a.priceCents - b.priceCents);
    expect(v.map((x: any) => x.market.position)).toEqual(['below_band', 'within_band', 'above_band']);
    expect(v[0].market).toMatchObject({ basis: 'model_year', sample: 14, region: 'BR', comparedWith: expect.stringContaining('2022') });
    expect(v[0].market.vsMedianPct).toBeLessThan(0); expect(v[2].market.vsMedianPct).toBeGreaterThan(0);
    expect(v[2].hint).toMatch(/acima da faixa observada/);
    expect(v[0].hint).toMatch(/versão e estado/);
    const f = mine(body, brand, few)[0];
    expect(f.market).toBeNull(); expect(f.hint).toMatch(/Sem amostra suficiente/);
    expect(body.summary).toMatchObject({ total: 4, belowBand: 1, withinBand: 1, aboveBand: 1, insufficient: 1, stockValueCents: 6_000_000 + 8_000_000 + 11_000_000 + 8_000_000 });
    expect(body.notes.join(' ')).toMatch(/ANUNCIADO/); expect(body.notes.join(' ')).toMatch(/Nenhum preço é alterado automaticamente/);
    expect(JSON.stringify(body)).not.toMatch(/barato|fraude|golpe|externalId|external_id/i);
  });

  it('usa o modelo inteiro quando o ano-modelo não tem amostra; sinaliza revisão de anúncio antigo acima da faixa', async () => {
    const brand = `brandstk${tag()}`; const m = `mod${tag()}`;
    await seedMarketListings(src.id, brand, m, spread(8_000_000, 12), { modelYear: 2022 });
    const id = await pub(brand, m, { modelYear: 2018, manufactureYear: 2018, priceCents: 12_000_000 });
    await pool.query("UPDATE vehicles SET published_at = now() - interval '45 days' WHERE id = $1", [id]);
    const it = mine((await stock()).body, brand, m)[0];
    expect(it.market).toMatchObject({ basis: 'model', position: 'above_band', comparedWith: expect.stringContaining('todos os anos') });
    expect(it.daysPublished).toBe(45);
    expect(it.hint).toMatch(/há 45 dias.*revisar preço, fotos e descrição/);
    expect((await stock()).body.summary.reviewSuggested).toBeGreaterThanOrEqual(1);
  });

  it('os anúncios da própria loja não entram na base de comparação', async () => {
    const brand = `brandstk${tag()}`; const m = `mod${tag()}`;
    await seedMarketListings(src.id, brand, m, spread(8_000_000, 10), { modelYear: 2022 });
    const o2 = await register(); const s2 = await makeStore(o2);
    await publishVehicle(o2, s2, { brand, model: m, priceCents: 8_000_000 }); // outra loja: entra na base
    await pub(brand, m, { priceCents: 8_000_000 });                            // a nossa: não entra
    await runSource('tratofeito');
    const own = mine((await stock()).body, brand, m)[0];
    expect(own.market.sample).toBe(11); // 10 sintéticos + 1 da outra loja (não 12)
    const theirs = (await stock(o2, s2)).body.items.find((i: any) => i.brand === brand && i.model === m);
    expect(theirs.market.sample).toBe(11); // 10 sintéticos + 1 da loja do dono (a dela é excluída)
  });

  it('interesse do próprio veículo: contagens na janela, sem identificar compradores', async () => {
    const brand = `brandstk${tag()}`; const m = `mod${tag()}`;
    const id = await pub(brand, m);
    const u = await register(); const u2 = await register();
    const ev = (user: string, type: string, daysAgo = 1) => pool.query(`INSERT INTO interest_events (user_id, type, vehicle_id, created_at) VALUES ($1,$2,$3, now() - ($4 || ' days')::interval)`, [user, type, id, String(daysAgo)]);
    await ev(u.id, 'view'); await ev(u2.id, 'view'); await ev(u.id, 'view', 30); await ev(u.id, 'favorite'); await ev(u2.id, 'contact');
    const it = mine((await stock()).body, brand, m)[0];
    expect(it.interest).toMatchObject({ views: 2, favorites: 1, contacts: 1, windowDays: 7 });
    expect(JSON.stringify(it)).not.toContain(u.id);
  });

  it('modelos com interesse na plataforma que a loja não tem (agregado e com k-anonimato)', async () => {
    const brand = `brandgap${tag()}`; const m = `mod${tag()}`; const m2 = `mod${tag()}`;
    const o2 = await register(); const s2 = await makeStore(o2);
    const hot = await publishVehicle(o2, s2, { brand, model: m }); const cold = await publishVehicle(o2, s2, { brand, model: m2 });
    await seedMarketListings(src.id, brand, m, spread(8_000_000, 12)); await seedMarketListings(src.id, brand, m2, spread(8_000_000, 12));
    const mk = async (n: number, vid: string) => { for (let i = 0; i < n; i++) { const u = await register(); await pool.query(`INSERT INTO interest_events (user_id, type, vehicle_id) VALUES ($1,'view',$2)`, [u.id, vid]); } };
    await mk(6, hot); await mk(3, cold); // 3 < k=5: não divulga
    const gaps = (await stock()).body.gaps;
    const g = gaps.find((x: any) => x.model === m);
    expect(g).toMatchObject({ brand, listingsObserved: 12 }); expect(g.demand.users).toBe(6); expect(g.demand.label).toMatch(/não representa a procura do mercado nem vendas/);
    expect(gaps.some((x: any) => x.model === m2)).toBe(false);
    // quem já tem o modelo em estoque não o vê como lacuna
    await pub(brand, m);
    expect((await stock()).body.gaps.some((x: any) => x.model === m)).toBe(false);
  });

  it('só estoque publicado/reservado da própria loja; filtros; isolamento; acesso; sem custo de crédito', async () => {
    const brand = `brandstk${tag()}`; const m = `mod${tag()}`;
    const pubId = await pub(brand, m); await pub(brand, m);
    await api().post('/api/inventory/vehicles').set(auth(owner, storeId)).send({ category: 'car', brand, model: m, version: 'RASCUNHO', manufactureYear: 2021, modelYear: 2022, mileage: 1, fuel: 'flex', transmission: 'manual', priceCents: 5_000_000 });
    await api().post(`/api/inventory/vehicles/${pubId}/status`).set(auth(owner, storeId)).send({ status: 'reserved' });
    const all = mine((await stock()).body, brand, m);
    expect(all).toHaveLength(2); expect(all.some((x: any) => x.version === 'RASCUNHO')).toBe(false); // rascunho fora
    expect(mine((await stock(owner, storeId, '?status=reserved')).body, brand, m)).toHaveLength(1);
    expect((await stock(owner, storeId, '?category=motorcycle')).body.items.some((x: any) => x.brand === brand)).toBe(false);
    expect((await stock(owner, storeId, '?status=sold')).status).toBe(400);
    const other = await register(); const os = await makeStore(other);
    expect((await stock(other, os)).body.items.some((x: any) => x.brand === brand)).toBe(false);
    expect((await stock(other, storeId)).status).toBe(403);
    expect((await api().get('/api/radar/stock')).status).toBe(401);
    const before = (await pool.query('SELECT count(*)::int AS n FROM credit_ledger WHERE store_id = $1', [storeId])).rows[0].n;
    await stock(); expect((await pool.query('SELECT count(*)::int AS n FROM credit_ledger WHERE store_id = $1', [storeId])).rows[0].n).toBe(before);
  });
});
