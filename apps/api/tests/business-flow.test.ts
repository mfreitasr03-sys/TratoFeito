import { describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { addMember, api, auth, carBody, makePlatformAdmin, makeStore, publishVehicle, register, uniq } from './helpers.js';

async function scenario() {
  const owner = await register('Dono'); const buyer = await register('Comprador');
  const storeId = await makeStore(owner);
  const vehicleId = await publishVehicle(owner, storeId, { brand: 'Honda', model: 'Civic', priceCents: 9000000 });
  return { owner, buyer, storeId, vehicleId };
}

describe('marketplace', () => {
  it('só lista publicados; rascunho e vendido saem; reservado aparece sinalizado', async () => {
    const o = await register(); const storeId = await makeStore(o);
    const brand = uniq('Marca');
    const draft = await api().post('/api/inventory/vehicles').set(auth(o, storeId)).send(carBody({ brand }));
    expect((await api().get('/api/market/vehicles').query({ brand })).body.total).toBe(0);
    expect((await api().get(`/api/market/vehicles/${draft.body.vehicle.id}`)).status).toBe(404);

    const id = await publishVehicle(o, storeId, { brand });
    expect((await api().get('/api/market/vehicles').query({ brand })).body.total).toBe(1);
    await api().post(`/api/inventory/vehicles/${id}/status`).set(auth(o, storeId)).send({ status: 'reserved' });
    const r = await api().get('/api/market/vehicles').query({ brand });
    expect(r.body.items[0].status).toBe('reserved');
    await api().post(`/api/inventory/vehicles/${id}/status`).set(auth(o, storeId)).send({ status: 'sold' });
    expect((await api().get('/api/market/vehicles').query({ brand })).body.total).toBe(0);
  });

  it('combina filtros, ordena e pagina', async () => {
    const o = await register(); const storeId = await makeStore(o);
    const brand = uniq('B');
    await publishVehicle(o, storeId, { brand, priceCents: 5000000, modelYear: 2018, mileage: 90000, fuel: 'gasoline', transmission: 'manual' });
    await publishVehicle(o, storeId, { brand, priceCents: 15000000, modelYear: 2023, mileage: 5000, fuel: 'flex', transmission: 'automatic', features: ['Teto solar', 'Ar-condicionado'] });
    const q = (extra: object) => api().get('/api/market/vehicles').query({ brand, ...extra });
    expect((await q({ priceMin: 10000000 })).body.total).toBe(1);
    expect((await q({ fuel: 'gasoline', transmission: 'manual' })).body.total).toBe(1);
    expect((await q({ yearMin: 2020 })).body.total).toBe(1);
    expect((await q({ mileageMax: 10000 })).body.total).toBe(1);
    expect((await q({ features: 'Teto solar,Ar-condicionado' })).body.total).toBe(1);
    expect((await q({ features: 'Teto solar,Inexistente' })).body.total).toBe(0);
    const asc = await q({ sort: 'price_asc' });
    expect(asc.body.items.map((v: any) => v.priceCents)).toEqual([5000000, 15000000]);
    expect((await q({ pageSize: 1, page: 2, sort: 'price_asc' })).body.items[0].priceCents).toBe(15000000);
    expect((await q({ priceMin: 'abc' })).status).toBe(400);
  });

  it('favoritos: registra preço de entrada, detecta mudança e notifica', async () => {
    const { owner, buyer, storeId, vehicleId } = await scenario();
    expect((await api().put(`/api/me/favorites/${vehicleId}`).set(auth(buyer))).status).toBe(204);
    await api().patch(`/api/inventory/vehicles/${vehicleId}`).set(auth(owner, storeId)).send({ priceCents: 8500000 });
    const favs = await api().get('/api/me/favorites').set(auth(buyer));
    expect(favs.body.favorites[0]).toMatchObject({ priceAtFavoriteCents: 9000000, priceChangeCents: -500000, available: true });
    const notes = await api().get('/api/me/notifications').set(auth(buyer));
    expect(notes.body.notifications.some((n: any) => n.type === 'price_change')).toBe(true);
    await api().post(`/api/inventory/vehicles/${vehicleId}/status`).set(auth(owner, storeId)).send({ status: 'sold' });
    expect((await api().get('/api/me/favorites').set(auth(buyer))).body.favorites[0].available).toBe(false);
    expect((await api().delete(`/api/me/favorites/${vehicleId}`).set(auth(buyer))).status).toBe(204);
    expect((await api().get('/api/me/favorites').set(auth(buyer))).body.favorites).toHaveLength(0);
  });

  it('compara 2-4 veículos e registra histórico (visualização, busca, swipe)', async () => {
    const { owner, buyer, storeId, vehicleId } = await scenario();
    const v2 = await publishVehicle(owner, storeId, { brand: 'Fiat', model: 'Argo' });
    const cmp = await api().get('/api/market/compare').query({ ids: `${vehicleId},${v2}` });
    expect(cmp.body.items).toHaveLength(2);
    expect((await api().get('/api/market/compare').query({ ids: vehicleId })).status).toBe(400);
    await api().get(`/api/market/vehicles/${vehicleId}`).set(auth(buyer));
    await api().get('/api/market/vehicles').set(auth(buyer)).query({ brand: 'Honda' });
    await api().post('/api/me/swipes').set(auth(buyer)).send({ vehicleId: v2, action: 'pass' });
    const types = (await api().get('/api/me/history').set(auth(buyer))).body.events.map((e: any) => e.type);
    expect(types).toEqual(expect.arrayContaining(['view', 'search', 'swipe_pass']));
    const deck = await api().get('/api/market/feed').query({ mode: 'swipe' }).set(auth(buyer));
    expect(deck.body.items.find((i: any) => i.id === v2)).toBeUndefined();
  });

  it('o feed personalizado explica o motivo com dados reais e não mostra a própria loja', async () => {
    const { owner, buyer, storeId, vehicleId } = await scenario();
    await api().put(`/api/me/favorites/${vehicleId}`).set(auth(buyer));
    const other = await register(); const otherStore = await makeStore(other);
    await publishVehicle(other, otherStore, { brand: 'Honda', model: 'Civic', priceCents: 9200000 });
    const feed = await api().get('/api/market/feed').set(auth(buyer));
    expect(feed.body.personalized).toBe(true);
    const sim = feed.body.items.find((i: any) => i.storeId === otherStore);
    expect(sim.reasons.join(' ')).toMatch(/Honda/);
    const own = await api().get('/api/market/feed').set(auth(owner));
    expect(own.body.items.some((i: any) => i.storeId === storeId)).toBe(false);
  });
});

describe('contato → lead → pipeline → venda', () => {
  it('fluxo completo, sem duplicar lead e persistindo cada mudança', async () => {
    const { owner, buyer, storeId, vehicleId } = await scenario();
    const seller = await register('Vendedor'); await addMember(storeId, seller.id, 'seller');

    const c1 = await api().post(`/api/market/vehicles/${vehicleId}/contact`).set(auth(buyer)).send({ message: 'Aceita troca?' });
    expect(c1.status).toBe(201);
    const c2 = await api().post(`/api/market/vehicles/${vehicleId}/contact`).set(auth(buyer)).send({});
    expect(c2.body.leadId).toBe(c1.body.leadId);
    expect(c2.body.conversationId).toBe(c1.body.conversationId);

    // lojista é notificado e vê o lead no estágio inicial
    const notes = await api().get('/api/me/notifications').set(auth(owner));
    expect(notes.body.notifications.some((n: any) => n.type === 'new_lead')).toBe(true);
    const pipe = await api().get('/api/crm/pipeline').set(auth(owner, storeId));
    expect(pipe.body.columns.find((c: any) => c.stage === 'new').leads).toHaveLength(1);

    const leadId = c1.body.leadId;
    expect((await api().post(`/api/crm/leads/${leadId}/stage`).set(auth(owner, storeId)).send({ stage: 'lost' })).status).toBe(400); // motivo obrigatório
    await api().post(`/api/crm/leads/${leadId}/stage`).set(auth(owner, storeId)).send({ stage: 'negotiation' });
    await api().post(`/api/crm/leads/${leadId}/assign`).set(auth(owner, storeId)).send({ userId: seller.id });
    await api().post(`/api/crm/leads/${leadId}/activities`).set(auth(seller, storeId)).send({ type: 'note', content: 'Cliente quer 5% de desconto' });
    const won = await api().post(`/api/crm/leads/${leadId}/stage`).set(auth(seller, storeId)).send({ stage: 'won', markVehicleSold: true });
    expect(won.body.lead.stage).toBe('won');
    expect(won.body.activities.map((a: any) => a.type)).toEqual(expect.arrayContaining(['created', 'stage_change', 'assignment', 'note']));

    // venda concluída sincroniza a disponibilidade com o marketplace
    expect((await api().get(`/api/market/vehicles/${vehicleId}`)).status).toBe(404);
    const dash = await api().get('/api/crm/dashboard').set(auth(owner, storeId));
    expect(dash.body.sales.count).toBe(1);
    expect(dash.body.sales.conversionRate).toBe(100);
    expect(dash.body.vehicles.soldTotal).toBe(1);
    const audit = await pool.query(`SELECT action FROM audit_events WHERE store_id = $1`, [storeId]);
    expect(audit.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['lead.stage', 'lead.assign', 'vehicle.status']));
  });

  it('não permite contato do próprio funcionário e exige login', async () => {
    const { owner, vehicleId } = await scenario();
    expect((await api().post(`/api/market/vehicles/${vehicleId}/contact`).send({})).status).toBe(401);
    expect((await api().post(`/api/market/vehicles/${vehicleId}/contact`).set(auth(owner)).send({})).status).toBe(409);
  });

  it('vendedor só vê leads próprios ou sem dono; gerente vê tudo', async () => {
    const { owner, storeId, vehicleId } = await scenario();
    const s1 = await register('V1'); const s2 = await register('V2');
    await addMember(storeId, s1.id, 'seller'); await addMember(storeId, s2.id, 'seller');
    const b1 = await register('B1'); const b2 = await register('B2');
    const l1 = (await api().post(`/api/market/vehicles/${vehicleId}/contact`).set(auth(b1)).send({})).body.leadId;
    const l2 = (await api().post(`/api/market/vehicles/${vehicleId}/contact`).set(auth(b2)).send({})).body.leadId;
    await api().post(`/api/crm/leads/${l1}/assign`).set(auth(owner, storeId)).send({ userId: s1.id });
    await api().post(`/api/crm/leads/${l2}/assign`).set(auth(owner, storeId)).send({ userId: s2.id });
    const seen = await api().get('/api/crm/leads').set(auth(s1, storeId));
    expect(seen.body.leads.map((l: any) => l.id)).toEqual([l1]);
    expect((await api().get(`/api/crm/leads/${l2}`).set(auth(s1, storeId))).status).toBe(403);
    expect((await api().get('/api/crm/leads').set(auth(owner, storeId))).body.leads).toHaveLength(2);
    // vendedor não pega lead de outro nem repassa
    expect((await api().post(`/api/crm/leads/${l1}/assign`).set(auth(s1, storeId)).send({ userId: s2.id })).status).toBe(403);
  });
});

describe('chat com IA assistiva', () => {
  it('troca de mensagens, não lidas, isolamento e IA que apenas sugere', async () => {
    const { owner, buyer, storeId, vehicleId } = await scenario();
    const intruder = await register('Intruso');
    const c = (await api().post(`/api/market/vehicles/${vehicleId}/contact`).set(auth(buyer)).send({ message: 'Qual o último preço? Achei caro, vi mais barato.' })).body;

    const storeList = await api().get('/api/crm/conversations').set(auth(owner, storeId));
    expect(storeList.body.conversations[0]).toMatchObject({ id: c.conversationId, unread: 1 });
    // terceiros não leem a conversa
    expect((await api().get(`/api/chat/conversations/${c.conversationId}`).set(auth(intruder))).status).toBe(404);
    expect((await api().post(`/api/chat/conversations/${c.conversationId}/messages`).set(auth(intruder)).send({ body: 'oi' })).status).toBe(404);
    const otherOwner = await register(); const otherStore = await makeStore(otherOwner);
    expect((await api().get(`/api/crm/conversations/${c.conversationId}`).set(auth(otherOwner, otherStore))).status).toBe(404);

    // IA sugere mas não envia
    const before = await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [c.conversationId]);
    const ai = await api().get(`/api/crm/conversations/${c.conversationId}/ai`).set(auth(owner, storeId));
    expect(ai.status).toBe(200);
    expect(ai.body.autoSend).toBe(false);
    expect(ai.body.suggestions.length).toBeGreaterThan(0);
    const after = await pool.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1', [c.conversationId]);
    expect(after.rows[0].n).toBe(before.rows[0].n);

    // loja abre (marca como lida), responde; comprador vê não lida e o lead registra primeira resposta
    await api().get(`/api/crm/conversations/${c.conversationId}`).set(auth(owner, storeId));
    expect((await api().get('/api/crm/conversations').set(auth(owner, storeId))).body.conversations[0].unread).toBe(0);
    expect((await api().post(`/api/crm/conversations/${c.conversationId}/messages`).set(auth(owner, storeId)).send({ body: '   ' })).status).toBe(400);
    expect((await api().post(`/api/crm/conversations/${c.conversationId}/messages`).set(auth(owner, storeId)).send({ body: 'Posso fazer um preço especial.' })).status).toBe(201);
    expect((await api().get('/api/me/summary').set(auth(buyer))).body.unreadMessages).toBe(1);
    const lead = await api().get(`/api/crm/leads/${c.leadId}`).set(auth(owner, storeId));
    expect(lead.body.lead.firstResponseAt).not.toBeNull();
    const conv = await api().get(`/api/chat/conversations/${c.conversationId}`).set(auth(buyer));
    expect(conv.body.messages).toHaveLength(2);
  });
});

describe('privacidade (LGPD) e relacionamento comprador-loja', () => {
  it('seguidor só aparece identificado se autorizou; exportação e exclusão de conta', async () => {
    const { owner, storeId } = await scenario();
    const open = await register('Aberto'); const closed = await register('Reservado');
    await api().put(`/api/me/following/${storeId}`).set(auth(open)).send({ shareProfile: true });
    await api().put(`/api/me/following/${storeId}`).set(auth(closed)).send({ shareProfile: false });
    expect((await api().get('/api/stores/current/followers').set(auth(owner, storeId))).body).toMatchObject({ total: 2 });
    const list = (await api().get('/api/stores/current/followers').set(auth(owner, storeId))).body.followers;
    expect(list.filter((f: any) => f.shared)).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(closed.email);
    const matches = await api().get('/api/crm/matches').set(auth(owner, storeId));
    expect(matches.body.followersTotal).toBe(2);
    expect(matches.body.visibleFollowers).toBe(1);

    const exp = await api().get('/api/me/export').set(auth(open));
    expect(exp.body.follows).toHaveLength(1);
    expect((await api().delete('/api/me').set(auth(owner))).status).toBe(400); // dono de loja não exclui sem transferir
    expect((await api().delete('/api/me').set(auth(open))).status).toBe(204);
    expect((await api().get('/api/me').set(auth(open))).status).toBe(401);
  });
});

describe('planos, relatórios e administração', () => {
  it('aplica limites do plano configurável por dado', async () => {
    const o = await register(); const storeId = await makeStore(o);
    const plan = await pool.query(`INSERT INTO plans (code, name, price_cents, max_vehicles) VALUES ($1,'Mini',0,1) RETURNING id`, [uniq('mini')]);
    const sub = await api().post('/api/billing/subscribe').set(auth(o, storeId)).send({ planId: plan.rows[0].id });
    expect(sub.status).toBe(201);
    await publishVehicle(o, storeId);
    const over = await api().post('/api/inventory/vehicles').set(auth(o, storeId)).send(carBody());
    expect(over.status).toBe(402);
    const usage = await api().get('/api/billing/subscription').set(auth(o, storeId));
    expect(usage.body).toMatchObject({ limits: { vehicles: 1 }, usage: { vehicles: 1 } });
  });

  it('relatório exporta CSV neutralizando injeção de fórmula', async () => {
    const o = await register(); const storeId = await makeStore(o);
    await api().post('/api/crm/leads').set(auth(o, storeId)).send({ name: '=HYPERLINK("http://x")', phone: '21999990000' });
    const csv = await api().get('/api/crm/reports/export.csv').set(auth(o, storeId));
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain(`"'=HYPERLINK(""http://x"")"`);
    const rep = await api().get('/api/crm/reports').set(auth(o, storeId)).query({ source: 'manual' });
    expect(rep.body.summary.total).toBe(1);
  });

  it('painel admin é isolado do admin de loja; modera, bloqueia e audita', async () => {
    const { owner, buyer, storeId, vehicleId } = await scenario();
    expect((await api().get('/api/admin/overview').set(auth(owner, storeId))).status).toBe(403);
    const admin = await register('Admin'); await makePlatformAdmin(admin.id);
    expect((await api().get('/api/admin/overview').set(auth(admin))).status).toBe(200);

    expect((await api().post(`/api/admin/vehicles/${vehicleId}/moderate`).set(auth(admin)).send({ reason: 'Fotos enganosas' })).status).toBe(204);
    expect((await api().get(`/api/market/vehicles/${vehicleId}`)).status).toBe(404);

    await api().post('/api/market/reports').set(auth(buyer)).send({ vehicleId, reason: 'fraud' });
    const reports = await api().get('/api/admin/reports').set(auth(admin)).query({ status: 'open' });
    const mine = reports.body.reports.find((r: any) => r.vehicleId === vehicleId);
    expect((await api().post(`/api/admin/reports/${mine.id}/resolve`).set(auth(admin)).send({ status: 'resolved', note: 'ok' })).status).toBe(204);

    expect((await api().post(`/api/admin/users/${buyer.id}/status`).set(auth(admin)).send({ status: 'blocked' })).status).toBe(204);
    expect((await api().get('/api/me').set(auth(buyer))).status).toBe(401);
    expect((await api().post('/api/auth/refresh').send({ refreshToken: buyer.refresh })).status).toBe(401);
    const au = await api().get('/api/admin/audit').set(auth(admin)).query({ action: 'admin.' });
    expect(au.body.events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['admin.vehicle_moderated', 'admin.user_blocked']));

    // planos configuráveis pela plataforma
    const p = await api().post('/api/admin/plans').set(auth(admin)).send({ code: uniq('p'), name: 'Teste', priceCents: 12345, features: ['a'] });
    expect(p.status).toBe(201);
    const upd = await api().patch(`/api/admin/plans/${p.body.plan.id}`).set(auth(admin)).send({ priceCents: 19900 });
    expect(upd.body.plan.priceCents).toBe(19900);
  });
});
