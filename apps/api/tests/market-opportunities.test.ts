import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { evaluateAllRules } from '../src/modules/market-radar/alerts.service.js';
import { runSource } from '../src/modules/market-radar/ingestion.service.js';
import { addMember, api, auth, makeMarketSource, makeStore, publishVehicle, register, seedMarketListings, uniq, type Session } from './helpers.js';

// Todos os anúncios abaixo são SINTÉTICOS e existem só nestes testes.
const tag = () => uniq('o').toLowerCase();
const spread = (center: number, n: number, step = 10_000) => Array.from({ length: n }, (_, i) => center + (i - Math.floor(n / 2)) * step);

let owner: Session; let manager: Session; let seller: Session; let storeId: string;
beforeAll(async () => {
  owner = await register(); storeId = await makeStore(owner);
  manager = await register(); await addMember(storeId, manager.id, 'manager');
  seller = await register(); await addMember(storeId, seller.id, 'seller');
});
const opps = async (qs = '') => (await api().get(`/api/radar/opportunities${qs}`).set(auth(owner, storeId))).body;

describe('oportunidades', () => {
  it('aponta anúncios abaixo da faixa, com posição (não "barato"), cautela para preço extremo e sem dado de loja', async () => {
    const m = tag(); const src = await makeMarketSource();
    const [, ids] = [0, await seedMarketListings(src.id, 'brandopp', m, [...spread(5_000_000, 14, 50_000), 4_500_000, 1_000_000])];
    const body = await opps('?category=car&state=RJ&limit=100');
    const mine = body.belowBand.filter((x: any) => x.vehicle.model === m);
    const moderate = mine.find((x: any) => x.priceCents === 4_500_000);
    const extreme = mine.find((x: any) => x.priceCents === 1_000_000);
    expect(moderate && extreme).toBeTruthy();
    expect(moderate).toMatchObject({ position: 'below_band', caution: null });
    expect(moderate.belowMedianPct).toBeLessThan(0);
    expect(moderate.segment.sample).toBeGreaterThanOrEqual(10);
    expect(extreme.caution).toMatch(/não é indício de fraude/);
    expect(body.note).toMatch(/não é preço negociado/i);
    expect(ids).toHaveLength(16);
    // sem dado de loja/vendedor/identificadores internos da fonte
    const text = JSON.stringify(mine);
    expect(text).not.toMatch(/store_id|storeId|seller_id|external_id|externalId|phone|email/);
    expect(text).not.toMatch(/barato|fraude comprovada|golpe/i);
  });

  it('com amostra insuficiente não sugere nada; fonte interna e fonte sem uso "display" nunca aparecem', async () => {
    const few = tag(); const src = await makeMarketSource();
    await seedMarketListings(src.id, 'brandopp', few, [5_000_000, 5_100_000, 3_000_000]);
    expect((await opps('?limit=100')).belowBand.some((x: any) => x.vehicle.model === few)).toBe(false);

    const m = tag();
    const base = await makeMarketSource(); // alimenta a faixa (agregado + exibição)
    await seedMarketListings(base.id, 'brandopp', m, spread(5_000_000, 14));
    const internal = await makeMarketSource({ kind: 'internal' });
    await seedMarketListings(internal.id, 'brandopp', m, [4_000_000]);
    const noDisplay = await makeMarketSource({ display: false });
    await seedMarketListings(noDisplay.id, 'brandopp', m, [4_100_000]);
    const shown = (await opps('?limit=100')).belowBand.filter((x: any) => x.vehicle.model === m);
    expect(shown).toHaveLength(0);
  });

  it('quedas de preço: só as relevantes, dentro da janela e de fonte com uso "display"', async () => {
    const m = tag(); const src = await makeMarketSource();
    const [big, small, old] = await seedMarketListings(src.id, 'brandopp', m, [5_000_000, 5_000_000, 5_000_000]);
    const change = (id: string, from: number, to: number, daysAgo: number) => pool.query(
      `INSERT INTO market_listing_changes (listing_id, type, old_value, new_value, observed_at) VALUES ($1,'price',$2,$3, now() - ($4 || ' days')::interval)`,
      [id, JSON.stringify({ priceCents: from }), JSON.stringify({ priceCents: to }), String(daysAgo)]);
    await change(big, 6_000_000, 5_000_000, 1);   // -16,7%
    await change(small, 5_030_000, 5_000_000, 1); // -0,6% (abaixo do relevante)
    await change(old, 6_000_000, 5_000_000, 30);  // fora da janela
    const drops = (await opps('?limit=100')).priceDrops.filter((x: any) => x.vehicle.model === m);
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({ listingId: big, fromCents: 6_000_000, toCents: 5_000_000, changePct: -16.7 });
    expect(drops[0].note).toMatch(/não indica preço de venda/);
  });

  it('exige login e vínculo com loja', async () => {
    expect((await api().get('/api/radar/opportunities')).status).toBe(401);
    expect((await api().get('/api/radar/opportunities').set(auth(await register()))).status).toBeGreaterThanOrEqual(400);
  });
});

describe('regras de alerta', () => {
  it('gerente/proprietário criam; vendedor só lê; duplicada = 409; modelo desconhecido = 404; validação', async () => {
    const m = tag(); const src = await makeMarketSource(); await seedMarketListings(src.id, 'brandrule', m, spread(5_000_000, 12));
    const body = { type: 'price_variation', category: 'car', brandKey: 'brandrule', modelKey: m, state: 'rj' };
    expect((await api().post('/api/radar/alert-rules').set(auth(seller, storeId)).send(body)).status).toBe(403);
    const ok = await api().post('/api/radar/alert-rules').set(auth(manager, storeId)).send(body);
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ type: 'price_variation', state: 'RJ', enabled: true, thresholdPct: null });
    expect((await api().post('/api/radar/alert-rules').set(auth(owner, storeId)).send(body)).status).toBe(409);
    expect((await api().post('/api/radar/alert-rules').set(auth(owner, storeId)).send({ ...body, modelKey: 'naoexiste' })).status).toBe(404);
    expect((await api().post('/api/radar/alert-rules').set(auth(owner, storeId)).send({ ...body, type: 'x' })).status).toBe(400);
    expect((await api().get('/api/radar/alert-rules').set(auth(seller, storeId))).body.items.some((r: any) => r.id === ok.body.id)).toBe(true);
    const patched = await api().patch(`/api/radar/alert-rules/${ok.body.id}`).set(auth(manager, storeId)).send({ enabled: false, thresholdPct: 10 });
    expect(patched.body).toMatchObject({ enabled: false, thresholdPct: 10 });
    expect((await api().patch(`/api/radar/alert-rules/${ok.body.id}`).set(auth(manager, storeId)).send({})).status).toBe(400);
    const audited = await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE store_id = $1 AND action LIKE 'market.alert_rule_%'", [storeId]);
    expect(audited.rows[0].n).toBeGreaterThanOrEqual(2);
    expect((await api().delete(`/api/radar/alert-rules/${ok.body.id}`).set(auth(manager, storeId))).status).toBe(204);
  });

  it('isolamento: outra loja não vê, altera nem apaga regras e alertas', async () => {
    const m = tag(); const src = await makeMarketSource(); await seedMarketListings(src.id, 'brandrule', m, spread(5_000_000, 12));
    const rule = (await api().post('/api/radar/alert-rules').set(auth(owner, storeId)).send({ type: 'new_opportunities', category: 'car', brandKey: 'brandrule', modelKey: m })).body;
    const other = await register(); const otherStore = await makeStore(other);
    expect((await api().get('/api/radar/alert-rules').set(auth(other, otherStore))).body.items.some((r: any) => r.id === rule.id)).toBe(false);
    expect((await api().patch(`/api/radar/alert-rules/${rule.id}`).set(auth(other, otherStore)).send({ enabled: false })).status).toBe(404);
    expect((await api().delete(`/api/radar/alert-rules/${rule.id}`).set(auth(other, otherStore))).status).toBe(404);
    // quem não é membro da loja não usa o X-Store-Id dela
    expect((await api().get('/api/radar/alert-rules').set(auth(other, storeId))).status).toBe(403);
    const still = await pool.query('SELECT 1 FROM market_alert_rules WHERE id = $1', [rule.id]);
    expect(still.rowCount).toBe(1);
  });
});

describe('avaliação de alertas', () => {
  const rule = (b: Session, body: Record<string, unknown>) => api().post('/api/radar/alert-rules').set(auth(b, storeId)).send(body);
  const alertsOf = async (s = storeId, who = owner) => (await api().get('/api/radar/alerts').set(auth(who, s))).body;

  it('novas oportunidades: gera 1 alerta (idempotente), notifica quem criou e respeita regra desativada', async () => {
    const m = tag(); const src = await makeMarketSource();
    await seedMarketListings(src.id, 'brandalt', m, [...spread(5_000_000, 14), 4_700_000], { firstSeenHoursAgo: 100 });
    const r = (await rule(manager, { type: 'new_opportunities', category: 'car', brandKey: 'brandalt', modelKey: m })).body;
    await evaluateAllRules();
    expect((await alertsOf()).items.filter((a: any) => a.ruleId === r.id)).toHaveLength(0); // nada novo nas últimas 24 h

    await seedMarketListings(src.id, 'brandalt', m, [4_600_000], { firstSeenHoursAgo: 1 });
    await evaluateAllRules(); await evaluateAllRules(); // duas execuções: sem duplicar
    const got = (await alertsOf()).items.filter((a: any) => a.ruleId === r.id);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: 'new_opportunities', read: false });
    expect(got[0].body).toMatch(/Confira versão, quilometragem e estado/);
    expect(got[0].payload).toMatchObject({ kind: 'new_opportunities', newCount: 1 });
    const n = await pool.query("SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND type = 'market.alert' AND data->>'ruleId' = $2", [manager.id, r.id]);
    expect(n.rows[0].n).toBe(1);

    // marcar como lido
    expect((await api().post(`/api/radar/alerts/${got[0].id}/read`).set(auth(seller, storeId))).status).toBe(204);
    expect((await alertsOf()).items.find((a: any) => a.id === got[0].id).read).toBe(true);

    // regra desativada não gera
    await api().patch(`/api/radar/alert-rules/${r.id}`).set(auth(manager, storeId)).send({ enabled: false });
    await pool.query('DELETE FROM market_alerts WHERE rule_id = $1', [r.id]);
    await evaluateAllRules();
    expect((await alertsOf()).items.filter((a: any) => a.ruleId === r.id)).toHaveLength(0);
  });

  it('variação de preço: só com histórico real e acima do limite; amostra insuficiente não alerta', async () => {
    const m = tag(); const src = await makeMarketSource();
    await seedMarketListings(src.id, 'brandalt', m, spread(6_000_000, 14));
    const r = (await rule(owner, { type: 'price_variation', category: 'car', brandKey: 'brandalt', modelKey: m })).body;
    await evaluateAllRules();
    expect((await alertsOf()).items.some((a: any) => a.ruleId === r.id)).toBe(false); // sem retrato anterior: nada a afirmar

    await pool.query(`INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, excluded_outliers, median_cents, p25_cents, p75_cents, min_cents, max_cents, source_ids)
      VALUES (current_date - 7, 'car', 'brandalt', $1, 'BR', 14, 0, 5000000, 4900000, 5100000, 4800000, 5200000, ARRAY[$2]::uuid[])`, [m, src.id]);
    await evaluateAllRules();
    const a = (await alertsOf()).items.find((x: any) => x.ruleId === r.id);
    expect(a.title).toMatch(/\+19,9%/);
    expect(a.body).toMatch(/preço anunciado, não negociado/);
    expect(a.payload).toMatchObject({ kind: 'price_variation', pct: 19.9, sample: 14 });

    const few = tag(); await seedMarketListings(src.id, 'brandalt', few, [5_000_000, 5_100_000]);
    const rf = (await rule(owner, { type: 'price_variation', category: 'car', brandKey: 'brandalt', modelKey: few })).body;
    await pool.query(`INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, median_cents, source_ids) VALUES (current_date - 7,'car','brandalt',$1,'BR',2,1000000,ARRAY[$2]::uuid[])`, [few, src.id]);
    await evaluateAllRules();
    expect((await alertsOf()).items.some((x: any) => x.ruleId === rf.id)).toBe(false);
  });

  it('interesse e relação interesse/oferta: respeitam k-anonimato e usam só dados reais de interação', async () => {
    const vOwner = await register(); const vStore = await makeStore(vOwner);
    const brand = `marcaalt${tag()}`; const model = `mod${tag()}`;
    const vehicleId = await publishVehicle(vOwner, vStore, { brand, model });
    await runSource('tratofeito');
    const src = await makeMarketSource();
    await seedMarketListings(src.id, brand, model, spread(5_000_000, 14));
    const users: Session[] = []; for (let i = 0; i < 8; i++) users.push(await register());
    const ev = (u: Session, daysAgo: number) => pool.query(`INSERT INTO interest_events (user_id, type, vehicle_id, created_at) VALUES ($1,'view',$2, now() - ($3 || ' days')::interval)`, [u.id, vehicleId, String(daysAgo)]);
    const up = (await rule(owner, { type: 'interest_up', category: 'car', brandKey: brand, modelKey: model })).body;
    const sd = (await rule(owner, { type: 'supply_demand', category: 'car', brandKey: brand, modelKey: model })).body;

    for (const u of users.slice(0, 4)) await ev(u, 1); // 4 usuários < 5: não divulga, não alerta
    await evaluateAllRules();
    expect((await alertsOf()).items.some((a: any) => a.ruleId === up.id || a.ruleId === sd.id)).toBe(false);

    for (const u of users.slice(4)) await ev(u, 1);          // 8 usuários agora
    for (const u of users.slice(0, 5)) await ev(u, 10);       // 5 na janela anterior => +60%
    await pool.query(`INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, median_cents, source_ids) VALUES (current_date - 7,'car',$1,$2,'BR',28,5000000,ARRAY[$3]::uuid[])`, [brand, model, src.id]);
    await evaluateAllRules();
    const items = (await alertsOf()).items;
    const i = items.find((a: any) => a.ruleId === up.id); const s = items.find((a: any) => a.ruleId === sd.id);
    expect(i.title).toMatch(/\+60%/);
    expect(i.body).toMatch(/não a procura do mercado nem vendas/);
    expect(i.payload).toMatchObject({ users: 8, previousUsers: 5, changePct: 60 });
    expect(s.payload).toMatchObject({ kind: 'supply_demand', users: 8, previousUsers: 5, listings: 14, listingsBefore: 28 });
    expect(s.payload.changePct).toBeGreaterThan(25);
    expect(JSON.stringify(items)).not.toContain(users[0].id); // nenhuma identificação de comprador
  });

  it('alertas são por loja: outra loja não os enxerga nem os marca como lidos', async () => {
    const m = tag(); const src = await makeMarketSource();
    await seedMarketListings(src.id, 'brandalt', m, [...spread(5_000_000, 14), 4_700_000], { firstSeenHoursAgo: 1 });
    const r = (await rule(owner, { type: 'new_opportunities', category: 'car', brandKey: 'brandalt', modelKey: m })).body;
    await evaluateAllRules();
    const mine = (await alertsOf()).items.find((a: any) => a.ruleId === r.id);
    expect(mine).toBeTruthy();
    const other = await register(); const otherStore = await makeStore(other);
    expect((await alertsOf(otherStore, other)).items.some((a: any) => a.id === mine.id)).toBe(false);
    expect((await api().post(`/api/radar/alerts/${mine.id}/read`).set(auth(other, otherStore))).status).toBe(404);
    expect((await alertsOf()).items.find((a: any) => a.id === mine.id).read).toBe(false);
    expect((await api().post('/api/radar/alerts/read-all').set(auth(owner, storeId))).status).toBe(204);
    expect((await alertsOf()).unread).toBe(0);
  });
});
