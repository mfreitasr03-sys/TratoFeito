import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { evaluateRule } from '../src/modules/market-radar/alerts.service.js';
import { getSettings } from '../src/modules/market-radar/settings.js';
import { api, auth, makeMarketSource, makeStore, publishVehicle, register, seedMarketListings, type Session } from './helpers.js';

/**
 * REGRESSÃO DOURADA do Radar. A referência (tests/fixtures/radar-golden.json) foi gerada executando ESTE MESMO teste no commit
 * anterior ao S0 (5e6e0e8, sem nenhuma alteração da telemetria). Qualquer diferença nas respostas de visão por modelo, regiões,
 * oportunidades, radar do estoque, análise ou alertas é uma mudança funcional e falha o teste.
 *
 * Para regenerar de propósito (somente com aprovação de mudança de metodologia): GOLDEN_WRITE=1 npx vitest run tests/market-golden.test.ts
 */
const FIXTURE = path.resolve(__dirname, 'fixtures/radar-golden.json');
const BRAND = 'goldmarca'; const MODEL = 'goldmodelo';
const spread = (center: number, n: number, step = 50_000) => Array.from({ length: n }, (_, i) => center + (i - Math.floor(n / 2)) * step);

let owner: Session; let storeId: string; let srcCode = '';

/** Remove o que varia a cada execução (ids, datas, nomes sorteados) sem tocar em nenhum valor de negócio. */
const norm = (v: unknown) => JSON.parse(JSON.stringify(v)
  .replaceAll(srcCode, '<src>')
  .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ts>')
  .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'));
/** Só o que é do segmento sintético deste teste (o banco de teste é compartilhado com outras suítes). */
const mine = (items: any[]) => items.filter((i) => JSON.stringify(i).includes(BRAND));

beforeAll(async () => {
  owner = await register(); storeId = await makeStore(owner);
  const src = await makeMarketSource(); srcCode = src.code;
  // 2 anos-modelo; anúncios recentes (2 h) abaixo da faixa para exercitar oportunidades; 2 UFs.
  await seedMarketListings(src.id, BRAND, MODEL, spread(8_000_000, 16), { modelYear: 2022, firstSeenHoursAgo: 120, state: 'RJ' });
  await seedMarketListings(src.id, BRAND, MODEL, spread(7_800_000, 6), { modelYear: 2022, firstSeenHoursAgo: 120, state: 'SP', mileage: 70_000 });
  await seedMarketListings(src.id, BRAND, MODEL, spread(6_500_000, 12), { modelYear: 2020, firstSeenHoursAgo: 300, state: 'RJ', mileage: 90_000 });
  await seedMarketListings(src.id, BRAND, MODEL, [5_000_000, 5_100_000], { modelYear: 2022, firstSeenHoursAgo: 2, state: 'RJ' });
  // retrato de 7 dias atrás para a variação de preço
  await pool.query(
    `INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, excluded_outliers, median_cents, p25_cents, p75_cents, min_cents, max_cents, source_ids)
     VALUES (current_date - 7, 'car', $1, $2, 'BR', 20, 0, 7_400_000, 7_000_000, 7_900_000, 6_000_000, 9_000_000, $3::uuid[])`, [BRAND, MODEL, [src.id]]);
  // estoque da loja: abaixo, dentro e acima da faixa
  for (const priceCents of [5_500_000, 8_000_000, 11_500_000]) await publishVehicle(owner, storeId, { brand: BRAND, model: MODEL, modelYear: 2022, manufactureYear: 2021, priceCents });
});

describe('regressão dourada do Radar (o S0 não pode alterar nenhum resultado)', () => {
  it('respostas de modelo, regiões, oportunidades, estoque, análise e alertas idênticas às do commit anterior ao S0', async () => {
    const q = `category=car&brandKey=${BRAND}&modelKey=${MODEL}`;
    const get = async (url: string) => { const r = await api().get(url).set(auth(owner, storeId)); expect(r.status, url).toBe(200); return r.body; };
    const out: Record<string, unknown> = {};
    out.compare = norm(await get(`/api/radar/compare?${q}&price=6000000`));
    out.compareRJ = norm(await get(`/api/radar/compare?${q}&state=RJ&modelYear=2022`));
    out.regions = norm(await get(`/api/radar/regions?${q}`));
    const opp = await get('/api/radar/opportunities?category=car&limit=100');
    out.opportunities = norm({ belowBand: mine(opp.belowBand), priceDrops: mine(opp.priceDrops) });
    const stock = await get('/api/radar/stock?category=car');
    out.stock = norm({ summary: stock.summary, items: mine(stock.items) });
    const an = await api().post('/api/radar/analyses').set(auth(owner, storeId)).send({ category: 'car', brandKey: BRAND, modelKey: MODEL, idempotencyKey: 'golden-analysis-key' });
    expect(an.status).toBe(201);
    out.analysis = norm(an.body.result);

    const s = await getSettings();
    const rule = (type: string) => ({ id: '00000000-0000-0000-0000-000000000000', store_id: storeId, created_by: owner.id, type, category: 'car', brand_key: BRAND, model_key: MODEL, brand: BRAND, model: MODEL, state: null, threshold_pct: null }) as any;
    out.alerts = norm({ price_variation: await evaluateRule(rule('price_variation'), s), new_opportunities: await evaluateRule(rule('new_opportunities'), s), supply_demand: await evaluateRule(rule('supply_demand'), s) });

    // proteção contra um golden vazio: o cenário realmente exercita os indicadores
    expect((out.compare as any).indicator.sample.n).toBeGreaterThan(10);
    expect((out.stock as any).items.length).toBe(3);
    expect((out.opportunities as any).belowBand.length).toBeGreaterThan(0);

    if (process.env.GOLDEN_WRITE) { fs.mkdirSync(path.dirname(FIXTURE), { recursive: true }); fs.writeFileSync(FIXTURE, JSON.stringify(out, null, 2) + '\n'); return; }
    const golden = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
    expect(out).toEqual(golden);
  });
});
