import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { addCredits } from '../src/modules/credits/credits.service.js';
import { analysisCsv, histogram } from '../src/modules/market-radar/analysis.service.js';
import { api, auth, makeMarketSource, makeStore, register, seedMarketListings, uniq, type Session } from './helpers.js';

// Análises aprofundadas + exportação. Anúncios SINTÉTICOS, só nestes testes. Créditos: custos de teste definidos aqui (nenhum preço real).
const tag = () => uniq('an').toLowerCase();
const spread = (center: number, n: number, step = 50_000) => Array.from({ length: n }, (_, i) => center + (i - Math.floor(n / 2)) * step);
const setPolicy = async (mode: 'unlimited' | 'enforced') => { await pool.query(`INSERT INTO credit_settings (key, value) VALUES ('mode', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [JSON.stringify(mode)]); };
const reset = async () => { await pool.query('DELETE FROM credit_settings'); await pool.query('DELETE FROM credit_actions'); };
const setCost = (code: string, cost: number) => pool.query(`INSERT INTO credit_actions (code, cost) VALUES ($1,$2) ON CONFLICT (code) DO UPDATE SET cost = $2`, [code, cost]);

let owner: Session; let storeId: string; let src: { id: string };
const model = tag(); const body = { category: 'car', brandKey: 'brandan', modelKey: model };
const create = (s = owner, id = storeId, b: object = body, key?: string) => { const r = api().post('/api/radar/analyses').set(auth(s, id)); if (key) r.set('Idempotency-Key', key); return r.send(b); };
const wallet = async (s = owner, id = storeId) => (await api().get('/api/credits').set(auth(s, id))).body;

beforeAll(async () => {
  await reset(); owner = await register(); storeId = await makeStore(owner);
  src = await makeMarketSource();
  await seedMarketListings(src.id, 'brandan', model, spread(8_000_000, 12), { modelYear: 2021, state: 'RJ', mileage: 30_000, firstSeenHoursAgo: 24 * 20 });
  await seedMarketListings(src.id, 'brandan', model, spread(9_000_000, 6), { modelYear: 2022, state: 'SP', mileage: 15_000, firstSeenHoursAgo: 24 * 3 });
  await setCost('radar.deep_analysis', 4); await setCost('radar.export', 2);
});
afterAll(reset);

describe('análise aprofundada (modo ilimitado de validação)', () => {
  it('gera o retrato completo, só registra o uso e não expõe dados de loja/anúncio', async () => {
    await setPolicy('unlimited');
    const r = await create();
    expect(r.status).toBe(201);
    expect(r.body.credits).toMatchObject({ mode: 'unlimited', charged: 0, wouldCost: 4 });
    const a = r.body.result;
    expect(a.scope).toMatchObject({ category: 'car', region: 'BR', modelYear: null });
    expect(a.headline.sample.n).toBe(18);
    expect(a.headline.price.medianCents).toBeGreaterThan(8_000_000);
    expect(a.byModelYear.map((y: any) => y.modelYear)).toEqual([2022, 2021]);
    expect(a.byModelYear[0].sample.n).toBe(6); // 2022: menos que o mínimo → sem preço
    expect(a.byModelYear[0].price).toBeNull();
    expect(a.byRegion.map((g: any) => g.state).sort()).toEqual(['RJ', 'SP']);
    expect(a.distribution.bins.reduce((n: number, b: any) => n + b.count, 0)).toBe(18);
    expect(a.byMileage.find((m: any) => m.fromKm === 20_000)).toMatchObject({ n: 12, sufficient: true });
    expect(a.byMileage.find((m: any) => m.fromKm === 0)).toMatchObject({ n: 6, sufficient: false, medianCents: null });
    expect(a.permanence).toMatchObject({ observedListings: 18, newListings7d: 6 });
    expect(a.permanence.note).toMatch(/Não é tempo de venda/);
    expect(a.trend.available).toBe(false);
    expect(a.findings[0]).toMatch(/Mediana anunciada/);
    expect(a.limitations.join(' ')).toMatch(/ANUNCIADOS, não negociados/);
    expect(a.limitations.join(' ')).toMatch(/não indicam venda/);
    const text = JSON.stringify(r.body);
    expect(text).not.toMatch(/store_id|seller_id|external_id|externalId|fingerprint|phone|email/);
    expect(text).not.toMatch(/barato|fraude comprovada/i);
    const w = await wallet();
    expect(w.ledger[0]).toMatchObject({ kind: 'metered', action: 'radar.deep_analysis', amount: 0, wouldCost: 4 });
    expect((await pool.query('SELECT credit_entry_id FROM market_analyses WHERE id = $1', [r.body.id])).rows[0].credit_entry_id).toBe(r.body.creditEntryId);
  });

  it('recorte por UF e ano-modelo; sem amostra suficiente: 422 e nenhum crédito usado', async () => {
    const rj = await create(owner, storeId, { ...body, state: 'rj', modelYear: 2021 });
    expect(rj.status).toBe(201);
    expect(rj.body.result.headline.sample.n).toBe(12);
    expect(rj.body.result.byRegion).toEqual([]);
    const before = (await wallet()).ledger.length;
    const sp = await create(owner, storeId, { ...body, state: 'SP' }); // 6 anúncios < mínimo
    expect(sp.status).toBe(422);
    expect(sp.body.error).toMatchObject({ code: 'insufficient_data', details: { n: 6, minRequired: 10 } });
    expect(sp.body.error.message).toMatch(/Nenhum crédito foi usado/);
    expect((await create(owner, storeId, { ...body, modelKey: 'inexistente' + tag() })).status).toBe(422);
    expect((await wallet()).ledger.length).toBe(before);
  });

  it('reabrir é grátis e mostra o retrato do momento do pedido, mesmo se o mercado mudar depois', async () => {
    const m = tag(); await seedMarketListings(src.id, 'brandan', m, spread(5_000_000, 12), { state: 'RJ' });
    const a = (await create(owner, storeId, { category: 'car', brandKey: 'brandan', modelKey: m })).body;
    await seedMarketListings(src.id, 'brandan', m, spread(5_000_000, 20), { state: 'RJ' }); // mercado muda
    const used = (await wallet()).ledger.length;
    const again = (await api().get(`/api/radar/analyses/${a.id}`).set(auth(owner, storeId))).body;
    expect(again.result.headline.sample.n).toBe(12);
    expect(again.result).toEqual(a.result);
    expect((await wallet()).ledger.length).toBe(used);
    const list = (await api().get('/api/radar/analyses').set(auth(owner, storeId))).body.items;
    expect(list.find((x: any) => x.id === a.id)).toMatchObject({ title: expect.stringContaining(m) });
    expect(list[0].result).toBeUndefined();
  });

  it('idempotência: a mesma chave não gera nem cobra duas vezes; chave inválida = 400; exige login', async () => {
    const k = `idem-${uniq()}-abcdef`;
    const a = await create(owner, storeId, body, k); const b = await create(owner, storeId, body, k);
    expect(a.status).toBe(201); expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ id: a.body.id, replayed: true, credits: { charged: 0 } });
    expect((await pool.query('SELECT count(*)::int AS n FROM market_analyses WHERE store_id = $1 AND idempotency_key = $2', [storeId, k])).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM credit_ledger WHERE store_id = $1 AND idempotency_key = $2", [storeId, `analysis:${k}`])).rows[0].n).toBe(1);
    expect((await create(owner, storeId, body, 'curta')).status).toBe(400);
    const kb = `body-${uniq()}-abcdef`; // também aceita a chave no corpo
    const c1 = await create(owner, storeId, { ...body, idempotencyKey: kb }); const c2 = await create(owner, storeId, { ...body, idempotencyKey: kb });
    expect([c1.status, c2.status, c2.body.id === c1.body.id]).toEqual([201, 200, true]);
    expect((await api().post('/api/radar/analyses').send(body)).status).toBe(401);
    expect((await create(owner, storeId, { ...body, category: 'barco' })).status).toBe(400);
  });
});

describe('histórico e variação', () => {
  it('usa só retratos reais: evolução e variação aparecem quando existem', async () => {
    const m = tag(); await seedMarketListings(src.id, 'brandan', m, spread(6_000_000, 14), { state: 'RJ' });
    const ins = (days: number, med: number) => pool.query(`INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, median_cents, source_ids)
      VALUES (current_date - $1::int, 'car', 'brandan', $2, 'BR', 14, $3, ARRAY[$4]::uuid[])`, [days, m, med, src.id]);
    await ins(30, 5_400_000); await ins(7, 5_000_000);
    const a = (await create(owner, storeId, { category: 'car', brandKey: 'brandan', modelKey: m })).body.result;
    expect(a.trend.available).toBe(true); expect(a.trend.points).toHaveLength(2);
    expect(a.variation).toMatchObject({ available: true, pct: 19.5 });
    expect(a.findings.join(' ')).toMatch(/\+19,5%/);
  });
});

describe('modo cobrado e exportação', () => {
  it('sem saldo: 402 e nada é salvo; com saldo debita; exportar cobra uma vez por análise', async () => {
    await setPolicy('enforced');
    const o = await register(); const id = await makeStore(o);
    const denied = await create(o, id);
    expect(denied.status).toBe(402); expect(denied.body.error).toMatchObject({ code: 'insufficient_credits', details: { balance: 0, cost: 4 } });
    expect((await pool.query('SELECT count(*)::int AS n FROM market_analyses WHERE store_id = $1', [id])).rows[0].n).toBe(0);
    await addCredits(id, 10, { kind: 'grant', reason: 'teste' });
    const a = await create(o, id);
    expect(a.status).toBe(201); expect(a.body.credits).toMatchObject({ mode: 'enforced', charged: 4, balance: 6 });

    const ex = await api().get(`/api/radar/analyses/${a.body.id}/export`).set(auth(o, id));
    expect(ex.status).toBe(200);
    expect(ex.headers['content-type']).toMatch(/text\/csv/);
    expect(ex.headers['content-disposition']).toMatch(/attachment; filename="radar-.*\.csv"/);
    expect(ex.text.startsWith('﻿')).toBe(true);
    expect(ex.text).toMatch(/Radar de Mercado - Análise aprofundada/);
    expect(ex.text).toMatch(/Mediana;P25;P75;Mínimo;Máximo/);
    expect(ex.text).toMatch(/\d{5},\d\d/); // reais com vírgula decimal
    expect(ex.text).toMatch(/ANUNCIADOS, não negociados/);
    expect(ex.text).not.toMatch(/store_id|external_id/);
    expect((await wallet(o, id)).balance).toBe(4);
    const again = await api().get(`/api/radar/analyses/${a.body.id}/export`).set(auth(o, id));
    expect(again.status).toBe(200); expect(again.text).toBe(ex.text);
    expect((await wallet(o, id)).balance).toBe(4); // baixar de novo é grátis
    expect((await api().get(`/api/radar/analyses/${a.body.id}/export?format=pdf`).set(auth(o, id))).status).toBe(400);
  });

  it('exportar sem saldo = 402; ação desativada = 403', async () => {
    const o = await register(); const id = await makeStore(o);
    await addCredits(id, 4, { kind: 'grant', reason: 'teste' });
    const a = (await create(o, id)).body; // gasta tudo (4)
    const no = await api().get(`/api/radar/analyses/${a.id}/export`).set(auth(o, id));
    expect(no.status).toBe(402); expect(no.body.error.code).toBe('insufficient_credits');
    await pool.query(`INSERT INTO credit_actions (code, cost, enabled) VALUES ('radar.export', 2, false) ON CONFLICT (code) DO UPDATE SET enabled = false`);
    expect((await api().get(`/api/radar/analyses/${a.id}/export`).set(auth(o, id))).status).toBe(403);
    await pool.query(`UPDATE credit_actions SET enabled = true WHERE code = 'radar.export'`);
    await setPolicy('unlimited');
  });

  it('CSV neutraliza injeção de fórmula', () => {
    const csv = analysisCsv({ createdAt: new Date(), result: {
      generatedAt: 'x', scope: { brand: '=HYPERLINK("http://x")', model: '+cmd', modelYear: null },
      headline: { regionLabel: 'BR', sources: [{ name: '@fonte' }], period: null, confidence: { level: 'high' }, sample: { n: 1, excludedOutliers: 0 }, price: null },
      byModelYear: [], byRegion: [], byMileage: [], trend: { available: false }, findings: ['-1+1'], limitations: [] } });
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")`);
    expect(csv).toContain("'@fonte"); expect(csv).toContain("'-1+1");
  });
});

describe('isolamento e funções puras', () => {
  it('outra loja não lê, exporta nem lista a análise', async () => {
    const mine = (await create()).body;
    const other = await register(); const otherStore = await makeStore(other);
    expect((await api().get(`/api/radar/analyses/${mine.id}`).set(auth(other, otherStore))).status).toBe(404);
    expect((await api().get(`/api/radar/analyses/${mine.id}/export`).set(auth(other, otherStore))).status).toBe(404);
    expect((await api().get('/api/radar/analyses').set(auth(other, otherStore))).body.items).toEqual([]);
    expect((await api().get(`/api/radar/analyses/${mine.id}`).set(auth(other, storeId))).status).toBe(403); // não é membro
    expect((await api().get('/api/radar/analyses/nao-e-uuid').set(auth(owner, storeId))).status).toBe(404);
  });

  it('histograma: soma das faixas = amostra; valor único e amostra mínima', () => {
    const h = histogram([100, 150, 200, 250, 300, 900], 4);
    expect(h).toHaveLength(4); expect(h.reduce((n, b) => n + b.count, 0)).toBe(6);
    expect(h[3].count).toBe(1);
    expect(histogram([500, 500, 500])).toEqual([{ fromCents: 500, toCents: 500, count: 3 }]);
    expect(histogram([1])).toEqual([]); expect(histogram([])).toEqual([]);
  });
});
