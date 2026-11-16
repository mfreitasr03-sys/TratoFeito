import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { addCredits, consume, getWallet, refund, runMonthlyGrants, withCredits } from '../src/modules/credits/credits.service.js';
import { api, auth, makePlatformAdmin, makeStore, register, uniq, type Session } from './helpers.js';

// Política de créditos: configurável, sem preços no código. Padrão = ilimitado (só registra). Dados sintéticos apenas nos testes.
let admin: Session; let owner: Session; let storeId: string;
const A = 'radar.deep_analysis'; const B = 'radar.export';
const adm = (m: 'get' | 'post' | 'patch' | 'put' | 'delete', path: string, body?: unknown) => { const r = api()[m](`/api/admin/credits${path}`).set(auth(admin)); return body === undefined ? r : r.send(body as object); };
const setPolicy = (body: object) => adm('patch', '/policy', body);
const wallet = async (s = owner, id = storeId) => (await api().get('/api/credits').set(auth(s, id))).body;
const freshStore = async () => { const o = await register(); return { o, id: await makeStore(o) }; };
const reset = async () => { await pool.query('DELETE FROM credit_settings'); await pool.query('DELETE FROM credit_actions'); };

beforeAll(async () => { admin = await register(); await makePlatformAdmin(admin.id); owner = await register(); storeId = await makeStore(owner); await reset(); });
afterAll(reset);

describe('modo ilimitado (padrão da validação)', () => {
  it('não cobra nem bloqueia, mas registra o uso e o custo de referência', async () => {
    expect((await adm('get', '/policy')).body.policy).toMatchObject({ mode: 'unlimited', monthlyGrant: 0 });
    expect((await adm('put', `/actions/${A}`, { cost: 5 })).status).toBe(200);
    const { o, id } = await freshStore();
    const r1 = await consume(id, o.id, A); const r2 = await consume(id, o.id, A);
    expect(r1).toMatchObject({ mode: 'unlimited', charged: 0, wouldCost: 5, balance: 0, replayed: false });
    expect(r2.balance).toBe(0); // nada foi debitado nem bloqueado, mesmo com saldo zero
    const w = await wallet(o, id);
    expect(w).toMatchObject({ unlimited: true, balance: 0 });
    expect(w.note).toMatch(/ilimitado/);
    expect(w.usageThisMonth.find((u: any) => u.action === A)).toMatchObject({ uses: 2, charged: 0, wouldCost: 10 });
    expect(w.actions.find((a: any) => a.code === A)).toMatchObject({ cost: 5, enabled: true });
    expect(w.ledger.every((l: any) => l.kind === 'metered' && l.amount === 0)).toBe(true);
  });

  it('o uso medido aparece no relatório do admin (base para definir preços)', async () => {
    const u = (await adm('get', '/usage')).body;
    expect(u.policy.mode).toBe('unlimited');
    const row = u.byAction.find((x: any) => x.action === A);
    expect(row.uses).toBeGreaterThanOrEqual(2); expect(row.wouldCost).toBeGreaterThanOrEqual(10); expect(u.usesPerStore.stores).toBeGreaterThanOrEqual(1); // (cobrança de outros arquivos de teste pode existir no mesmo mês)
    expect((await adm('get', '/usage?month=2020-13')).status).toBe(400);
    expect((await adm('get', '/usage?month=2020-01')).body.byAction).toEqual([]);
  });
});

describe('administração da política', () => {
  it('só admin da plataforma; valida valores; audita; ação desconhecida = 404', async () => {
    for (const [m, p] of [['get', '/policy'], ['patch', '/policy'], ['put', `/actions/${A}`], ['post', '/adjust'], ['get', '/usage'], ['post', '/run-grants']] as const)
      expect((await api()[m](`/api/admin/credits${p}`).set(auth(owner, storeId)).send({})).status).toBe(403);
    expect((await api().get('/api/admin/credits/policy')).status).toBe(401);
    expect((await setPolicy({ mode: 'gratis' })).status).toBe(400);
    expect((await setPolicy({})).status).toBe(400);
    expect((await setPolicy({ monthlyGrant: -1 })).status).toBe(400);
    expect((await adm('put', '/actions/nao.existe', { cost: 1 })).status).toBe(404);
    expect((await adm('put', `/actions/${A}`, { cost: -2 })).status).toBe(400);
    expect((await setPolicy({ monthlyGrant: 0 })).status).toBe(200);
    const logs = await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action IN ('credits.policy_updated','credits.action_updated') AND actor_id = $1", [admin.id]);
    expect(logs.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it('a loja não tem rota para creditar a si mesma', async () => {
    for (const m of ['post', 'put', 'patch'] as const) expect((await api()[m]('/api/credits').set(auth(owner, storeId)).send({ amount: 1000 })).status).toBe(404);
    expect((await api().get('/api/credits').set(auth(await register(), storeId))).status).toBe(403); // não é membro
  });
});

describe('modo cobrado (enforced) — troca só por configuração', () => {
  it('debita, recusa sem saldo (402), é idempotente e nunca deixa o saldo negativo', async () => {
    await adm('put', `/actions/${A}`, { cost: 5 });
    expect((await setPolicy({ mode: 'enforced' })).body.policy.mode).toBe('enforced');
    const { o, id } = await freshStore();
    await expect(consume(id, o.id, A)).rejects.toMatchObject({ status: 402, code: 'insufficient_credits', details: { balance: 0, cost: 5 } });
    expect((await adm('post', '/adjust', { storeId: id, amount: 12, reason: 'Crédito de teste' })).status).toBe(201);
    const r = await consume(id, o.id, A, { idempotencyKey: 'op-123-abc' });
    expect(r).toMatchObject({ mode: 'enforced', charged: 5, balance: 7 });
    const again = await consume(id, o.id, A, { idempotencyKey: 'op-123-abc' });
    expect(again).toMatchObject({ replayed: true, balance: 7, entryId: r.entryId }); // sem cobrar duas vezes
    const w = await wallet(o, id);
    expect(w).toMatchObject({ unlimited: false, balance: 7 });
    expect(w.usageThisMonth.find((u: any) => u.action === A)).toMatchObject({ uses: 1, charged: 5 });
    // concorrência: saldo 7, custo 5 -> só uma passa
    const res = await Promise.allSettled(Array.from({ length: 5 }, () => consume(id, o.id, A)));
    expect(res.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((await wallet(o, id)).balance).toBe(2);
  });

  it('estorno devolve uma única vez; withCredits estorna se a ação falha; custo 0 só registra; ação desabilitada é recusada', async () => {
    const { o, id } = await freshStore();
    await addCredits(id, 10, { kind: 'grant', reason: 'teste' });
    const r = await consume(id, o.id, A);
    expect(await refund(id, r.entryId, 'teste')).toMatchObject({ refunded: 5, balance: 10 });
    expect(await refund(id, r.entryId, 'de novo')).toMatchObject({ refunded: 0, balance: 10 });
    await expect(withCredits(id, o.id, A, async () => { throw new Error('falhou'); })).rejects.toThrow('falhou');
    expect((await wallet(o, id)).balance).toBe(10);
    expect(await withCredits(id, o.id, A, async (x) => x.charged)).toBe(5);
    expect((await wallet(o, id)).balance).toBe(5);
    // custo 0 em modo cobrado: registra e não debita
    expect(await consume(id, o.id, B)).toMatchObject({ charged: 0, wouldCost: 0, balance: 5 });
    // desabilitada: recusada
    await adm('put', `/actions/${B}`, { enabled: false });
    await expect(consume(id, o.id, B)).rejects.toMatchObject({ status: 403 });
    await adm('put', `/actions/${B}`, { enabled: true });
  });

  it('voltar ao modo ilimitado libera de novo, sem mudar código nem schema', async () => {
    const { o, id } = await freshStore();
    await expect(consume(id, o.id, A)).rejects.toMatchObject({ status: 402 });
    await setPolicy({ mode: 'unlimited' });
    expect(await consume(id, o.id, A)).toMatchObject({ mode: 'unlimited', charged: 0, wouldCost: 5 });
  });
});

describe('ajustes e extrato', () => {
  it('ajuste manual: motivo obrigatório, idempotente, nunca negativo, e entra no extrato com autor', async () => {
    const { o, id } = await freshStore();
    expect((await adm('post', '/adjust', { storeId: id, amount: 10, reason: 'x' })).status).toBe(400);
    expect((await adm('post', '/adjust', { storeId: id, amount: 0, reason: 'sem efeito' })).status).toBe(400);
    expect((await adm('post', '/adjust', { storeId: '00000000-0000-4000-8000-000000000000', amount: 5, reason: 'loja inexistente' })).status).toBe(404);
    const key = `adj-${uniq()}-12345`;
    const a = await adm('post', '/adjust', { storeId: id, amount: 10, reason: 'Bônus de validação', idempotencyKey: key });
    const b = await adm('post', '/adjust', { storeId: id, amount: 10, reason: 'Bônus de validação', idempotencyKey: key });
    expect(a.body.balance).toBe(10); expect(b.body).toMatchObject({ balance: 10, applied: false });
    expect((await adm('post', '/adjust', { storeId: id, amount: -50, reason: 'Estorno exagerado' })).status).toBe(409);
    expect((await adm('post', '/adjust', { storeId: id, amount: -4, reason: 'Correção' })).body.balance).toBe(6);
    const w = await wallet(o, id);
    expect(w.ledger.map((l: any) => l.kind)).toEqual(['adjustment', 'grant']);
    expect(w.ledger[0]).toMatchObject({ amount: -4, balanceAfter: 6, reason: 'Correção' });
  });

  it('isolamento: cada loja vê apenas a própria carteira e o próprio extrato', async () => {
    const a = await freshStore(); const b = await freshStore();
    await addCredits(a.id, 9, { kind: 'grant', reason: 'só da loja A' });
    expect((await wallet(a.o, a.id)).balance).toBe(9);
    const wb = await wallet(b.o, b.id);
    expect(wb.balance).toBe(0); expect(JSON.stringify(wb.ledger)).not.toContain('só da loja A');
    expect((await api().get('/api/credits').set(auth(b.o, a.id))).status).toBe(403);
  });
});

describe('concessão por período de assinatura', () => {
  const subscribe = async (id: string, planId: string, status: string, start: Date) => {
    const upd = await pool.query(`UPDATE subscriptions SET plan_id = $2, status = $3, current_period_start = $4, current_period_end = $4::timestamptz + interval '30 days' WHERE store_id = $1 AND status <> 'canceled'`, [id, planId, status, start]);
    if (!upd.rowCount) await pool.query(`INSERT INTO subscriptions (store_id, plan_id, status, current_period_start, current_period_end) VALUES ($1,$2,$3,$4,$4::timestamptz + interval '30 days')`, [id, planId, status, start]);
  };
  const plan = async () => (await pool.query(`INSERT INTO plans (code, name, price_cents) VALUES ($1,$1,0) RETURNING id`, [uniq('pl')])).rows[0].id as string;

  it('concede os créditos do plano uma vez por período; renovar concede de novo; reexecutar não duplica', async () => {
    const { o, id } = await freshStore(); const planId = await plan();
    await subscribe(id, planId, 'active', new Date('2026-10-01T00:00:00Z'));
    expect((await adm('put', `/plan-grants/${planId}`, { credits: 20 })).body).toMatchObject({ credits: 20 });
    await runMonthlyGrants(); await runMonthlyGrants();
    expect((await wallet(o, id)).balance).toBe(20);
    expect((await wallet(o, id)).monthlyGrant).toMatchObject({ credits: 20 });
    await subscribe(id, planId, 'active', new Date('2026-11-01T00:00:00Z')); // renovação
    await runMonthlyGrants(); await runMonthlyGrants();
    expect((await wallet(o, id)).balance).toBe(40);
    expect((await adm('get', '/plan-grants')).body.items.find((p: any) => p.planId === planId).credits).toBe(20);
    expect((await adm('delete', `/plan-grants/${planId}`)).status).toBe(204);
  });

  it('sem override usa a concessão padrão da política; zero, assinatura cancelada ou em atraso não concedem', async () => {
    const planId = await plan();
    const s = { act: await freshStore(), past: await freshStore(), canc: await freshStore(), zero: await freshStore() };
    await subscribe(s.act.id, planId, 'trialing', new Date('2026-11-02T00:00:00Z'));
    await subscribe(s.past.id, planId, 'past_due', new Date('2026-11-02T00:00:00Z'));
    await subscribe(s.canc.id, planId, 'canceled', new Date('2026-11-02T00:00:00Z'));
    await subscribe(s.zero.id, planId, 'active', new Date('2026-11-02T00:00:00Z'));
    await pool.query('INSERT INTO credit_plan_grants (plan_id, credits) VALUES ($1, 0)', [planId]); // plano com 0 explícito
    await runMonthlyGrants();
    expect((await wallet(s.zero.o, s.zero.id)).balance).toBe(0);
    await pool.query('DELETE FROM credit_plan_grants WHERE plan_id = $1', [planId]);
    expect((await setPolicy({ monthlyGrant: 7 })).body.policy.monthlyGrant).toBe(7);
    expect((await adm('post', '/run-grants')).status).toBe(200);
    expect((await wallet(s.act.o, s.act.id)).balance).toBe(7);
    for (const k of ['past', 'canc'] as const) expect((await wallet(s[k].o, s[k].id)).balance).toBe(0);
    await setPolicy({ monthlyGrant: 0 });
  });
});
