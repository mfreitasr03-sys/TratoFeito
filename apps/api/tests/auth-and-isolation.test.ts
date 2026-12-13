import { describe, expect, it } from 'vitest';
import { api, auth, carBody, makeStore, publishVehicle, register, uniq } from './helpers.js';

describe('autenticação', () => {
  it('cadastra, loga e renova sessão com rotação (reuso fora da janela é rejeitado — C2)', async () => {
    const s = await register('Ana');
    const login = await api().post('/api/auth/login').send({ email: s.email, password: 'Senha@1234' });
    expect(login.status).toBe(200);
    const r1 = await api().post('/api/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.refreshToken).not.toBe(login.body.refreshToken);
    // reapresentar dentro da janela de tolerância multi-aba (nº 39) não desloga;
    // reuso sequencial após a janela, com revogação em cadeia, é coberto por
    // session-reuse.test.ts (C2, nº 38).
    const concurrent = await api().post('/api/auth/refresh').send({ refreshToken: login.body.refreshToken });
    expect(concurrent.status).toBe(200);
  });

  it('não vaza se o e-mail existe e valida entrada', async () => {
    const s = await register();
    const wrong = await api().post('/api/auth/login').send({ email: s.email, password: 'errada123' });
    const ghost = await api().post('/api/auth/login').send({ email: 'nao@existe.dev', password: 'errada123' });
    expect(wrong.status).toBe(401);
    expect(ghost.body.error.message).toBe(wrong.body.error.message);
    const weak = await api().post('/api/auth/register').send({ name: 'X Y', email: 'a@b.dev', password: '123', acceptTerms: true });
    expect(weak.status).toBe(400);
    const noTerms = await api().post('/api/auth/register').send({ name: 'X Y', email: 'a2@b.dev', password: 'Senha@1234' });
    expect(noTerms.status).toBe(400);
    const dup = await api().post('/api/auth/register').send({ name: 'Dup', email: s.email, password: 'Senha@1234', acceptTerms: true });
    expect(dup.status).toBe(409);
  });

  it('a mesma conta ganha o ambiente lojista sem novo login', async () => {
    const s = await register();
    const before = await api().get('/api/me').set(auth(s));
    expect(before.body.environments).toEqual({ buyer: true, seller: false, admin: false });
    const storeId = await makeStore(s);
    const after = await api().get('/api/me').set(auth(s));
    expect(after.body.environments.seller).toBe(true);
    expect(after.body.stores[0]).toMatchObject({ id: storeId, role: 'owner' });
  });
});

describe('isolamento entre lojas e RBAC', () => {
  it('uma loja não acessa nem altera dados de outra', async () => {
    const a = await register('Dono A'); const b = await register('Dono B');
    const storeA = await makeStore(a); const storeB = await makeStore(b);
    const vehicleA = await publishVehicle(a, storeA);

    // B tenta usar o contexto da loja A
    expect((await api().get('/api/inventory/vehicles').set(auth(b, storeA))).status).toBe(403);
    expect((await api().get('/api/crm/leads').set(auth(b, storeA))).status).toBe(403);
    // B no próprio contexto não enxerga nem edita o veículo de A
    expect((await api().get(`/api/inventory/vehicles/${vehicleA}`).set(auth(b, storeB))).status).toBe(404);
    expect((await api().patch(`/api/inventory/vehicles/${vehicleA}`).set(auth(b, storeB)).send({ priceCents: 1 })).status).toBe(404);
    expect((await api().delete(`/api/inventory/vehicles/${vehicleA}`).set(auth(b, storeB))).status).toBe(404);
    const list = await api().get('/api/inventory/vehicles').set(auth(b, storeB));
    expect(list.body.total).toBe(0);
  });

  it('exige autenticação e vínculo de loja', async () => {
    const noLogin = await api().get('/api/inventory/vehicles');
    expect(noLogin.status).toBe(401);
    const buyer = await register();
    expect((await api().get('/api/inventory/vehicles').set(auth(buyer))).status).toBe(403);
    expect((await api().get('/api/inventory/vehicles').set(auth(buyer, 'nao-e-uuid'))).status).toBe(403);
  });

  it('papéis: vendedor não gerencia equipe nem exclui; gerente exclui', async () => {
    const owner = await register(); const seller = await register('Vend'); const mgr = await register('Ger');
    const storeId = await makeStore(owner);
    const { addMember } = await import('./helpers.js');
    await addMember(storeId, seller.id, 'seller'); await addMember(storeId, mgr.id, 'manager');
    const v = await publishVehicle(owner, storeId);
    expect((await api().post('/api/stores/current/team/invitations').set(auth(seller, storeId)).send({ email: `${uniq()}@x.dev`, role: 'seller' })).status).toBe(403);
    expect((await api().delete(`/api/inventory/vehicles/${v}`).set(auth(seller, storeId))).status).toBe(403);
    expect((await api().patch('/api/stores/current').set(auth(seller, storeId)).send({ phone: '1' })).status).toBe(403);
    // Regra 12: publicado não é excluído (preserva histórico); rascunho pode ser, por gerente.
    expect((await api().delete(`/api/inventory/vehicles/${v}`).set(auth(mgr, storeId))).status).toBe(409);
    const draft = await api().post('/api/inventory/vehicles').set(auth(owner, storeId)).send(carBody());
    expect((await api().delete(`/api/inventory/vehicles/${draft.body.vehicle.id}`).set(auth(seller, storeId))).status).toBe(403);
    expect((await api().delete(`/api/inventory/vehicles/${draft.body.vehicle.id}`).set(auth(mgr, storeId))).status).toBe(204);
  });

  it('valida dados do veículo', async () => {
    const o = await register(); const s = await makeStore(o);
    const bad = await api().post('/api/inventory/vehicles').set(auth(o, s)).send(carBody({ priceCents: -5, fuel: 'agua' }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('validation_error');
  });
});
