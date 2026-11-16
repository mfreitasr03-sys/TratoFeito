import Stripe from 'stripe';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { StripeGateway, setGateway, type PriceInfo } from '../src/shared/payment-gateway.js';
import { api, auth, makePlatformAdmin, makeStore, register, uniq } from './helpers.js';

const WH = 'whsec_test_secret';

class FakeGateway extends StripeGateway {
  prices = new Map<string, PriceInfo>();
  canceled: string[] = [];
  customers = 0;
  constructor() { super('sk_test_fake', WH); }
  async createCustomer() { this.customers++; return `cus_${uniq('c')}`; }
  async createCheckoutSession(p: any) { return { url: `https://checkout.stripe.test/${p.priceId}` }; }
  async createPortalSession() { return { url: 'https://portal.stripe.test/x' }; }
  async retrievePrice(id: string): Promise<PriceInfo> { const p = this.prices.get(id); if (!p) throw new Error('not found'); return p; }
  async setCancelAtPeriodEnd(id: string) { this.canceled.push(id); }
}

const fake = new FakeGateway();
const signer = new Stripe('sk_test_fake');
let seq = 0;
const evt = (type: string, object: any, created = Math.floor(Date.now() / 1000)) =>
  ({ id: `evt_${uniq('e')}${seq++}`, object: 'event', type, created, data: { object } });
const send = (e: any, signature?: string) => {
  const payload = JSON.stringify(e);
  const sig = signature ?? signer.webhooks.generateTestHeaderString({ payload, secret: WH });
  return api().post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('stripe-signature', sig).send(payload);
};
const subObj = (o: { id: string; storeId: string; priceId: string; status?: string; cancel?: boolean }) => ({
  id: o.id, object: 'subscription', status: o.status ?? 'active', customer: `cus_${o.storeId.slice(0, 8)}`, metadata: { storeId: o.storeId },
  cancel_at_period_end: Boolean(o.cancel), current_period_start: 1_800_000_000, current_period_end: 1_802_592_000,
  items: { data: [{ price: { id: o.priceId } }] },
});

describe('pagamentos com Stripe', () => {
  beforeAll(() => setGateway(fake));
  afterAll(() => setGateway(null));

  async function setup() {
    const owner = await register(); const storeId = await makeStore(owner);
    const admin = await register('Admin'); await makePlatformAdmin(admin.id);
    const priceId = `price_${uniq('P')}`.replace(/[^A-Za-z0-9_]/g, '');
    fake.prices.set(priceId, { id: priceId, active: true, type: 'recurring', currency: 'brl', unitAmount: 29900, interval: 'month' });
    const plan = await api().post('/api/admin/plans').set(auth(admin)).send({ code: uniq('pro'), name: 'Pro', priceCents: 29900, stripePriceId: priceId });
    expect(plan.status).toBe(201);
    return { owner, storeId, admin, priceId, planId: plan.body.plan.id as string };
  }

  it('só vincula Price do Stripe que confere com valor, moeda e periodicidade do plano', async () => {
    const { admin, priceId, planId } = await setup();
    const bad = await api().post('/api/admin/plans').set(auth(admin)).send({ code: uniq('x'), name: 'Plano X', priceCents: 10000, stripePriceId: priceId });
    expect(bad.status).toBe(400);
    expect((await api().patch(`/api/admin/plans/${planId}`).set(auth(admin)).send({ priceCents: 31900 })).status).toBe(400);
    const dupe = await api().post('/api/admin/plans').set(auth(admin)).send({ code: uniq('y'), name: 'Plano Y', priceCents: 29900, stripePriceId: priceId });
    expect(dupe.status, JSON.stringify(dupe.body)).toBe(409);
    expect((await api().post('/api/admin/plans').set(auth(admin)).send({ code: uniq('z'), name: 'Plano Z', priceCents: 1, stripePriceId: 'price_naoexiste' })).status).toBe(400);
  });

  it('checkout: só o proprietário; plano pago não é contratado sem pagar; cliente Stripe é reaproveitado', async () => {
    const { owner, storeId, planId, priceId } = await setup();
    const buyer = await register();
    expect((await api().post('/api/billing/checkout').set(auth(buyer, storeId)).send({ planId })).status).toBeGreaterThanOrEqual(403);
    const before = fake.customers;
    const a = await api().post('/api/billing/checkout').set(auth(owner, storeId)).send({ planId });
    expect(a.status).toBe(201);
    expect(a.body.url).toContain(priceId);
    await api().post('/api/billing/checkout').set(auth(owner, storeId)).send({ planId });
    expect(fake.customers - before).toBe(1);
    // atalho manual não pode ativar plano pago sem pagamento
    expect((await api().post('/api/billing/subscribe').set(auth(owner, storeId)).send({ planId })).status).toBe(400);
  });

  it('webhook: rejeita assinatura inválida e corpo adulterado', async () => {
    const { storeId, priceId } = await setup();
    const e = evt('customer.subscription.created', subObj({ id: `sub_${uniq('s')}`, storeId, priceId }));
    expect((await send(e, 't=1,v1=deadbeef')).status).toBe(400);
    const payload = JSON.stringify(e);
    const sig = signer.webhooks.generateTestHeaderString({ payload, secret: WH });
    const tampered = await api().post('/api/webhooks/stripe').set('Content-Type', 'application/json').set('stripe-signature', sig).send(payload.replace('active', 'canceled'));
    expect(tampered.status).toBe(400);
    expect((await api().post('/api/webhooks/stripe').send({})).status).toBe(400);
    const n = await pool.query('SELECT count(*)::int AS n FROM subscriptions WHERE store_id = $1', [storeId]);
    expect(n.rows[0].n).toBe(0);
  });

  it('webhook: ativa a assinatura, é idempotente, ignora evento antigo e cancelamento é final', async () => {
    const { owner, storeId, priceId, planId } = await setup();
    const subId = `sub_${uniq('s')}`;
    const now = Math.floor(Date.now() / 1000);
    const created = evt('customer.subscription.created', subObj({ id: subId, storeId, priceId }), now);
    expect((await send(created)).body.result).toBe('processed');
    expect((await send(created)).body.result).toBe('duplicate');
    const cur = await api().get('/api/billing/subscription').set(auth(owner, storeId));
    expect(cur.body.subscription.status).toBe('active');
    expect(cur.body.subscription.planName).toBe('Pro');
    expect(cur.body.managedByStripe).toBe(true);
    const rows = await pool.query("SELECT count(*)::int AS n FROM subscriptions WHERE store_id = $1 AND status <> 'canceled'", [storeId]);
    expect(rows.rows[0].n).toBe(1);

    // evento mais antigo chegando depois não desfaz o estado
    await send(evt('customer.subscription.updated', subObj({ id: subId, storeId, priceId, status: 'past_due' }), now - 500));
    expect((await pool.query('SELECT status FROM subscriptions WHERE stripe_subscription_id = $1', [subId])).rows[0].status).toBe('active');

    await send(evt('customer.subscription.updated', subObj({ id: subId, storeId, priceId, cancel: true }), now + 10));
    expect((await pool.query('SELECT cancel_at_period_end FROM subscriptions WHERE stripe_subscription_id = $1', [subId])).rows[0].cancel_at_period_end).toBe(true);

    await send(evt('customer.subscription.deleted', subObj({ id: subId, storeId, priceId, status: 'canceled' }), now + 20));
    await send(evt('customer.subscription.updated', subObj({ id: subId, storeId, priceId }), now + 30));
    expect((await pool.query('SELECT status FROM subscriptions WHERE stripe_subscription_id = $1', [subId])).rows[0].status).toBe('canceled');
    expect(planId).toBeTruthy();
  });

  it('faturas: registra pagamento sem duplicar; falha marca em atraso e avisa; pagamento recupera', async () => {
    const { owner, storeId, priceId } = await setup();
    const subId = `sub_${uniq('s')}`; const now = Math.floor(Date.now() / 1000);
    await send(evt('customer.subscription.created', subObj({ id: subId, storeId, priceId }), now));
    const inv = (id: string, extra: any = {}) => ({ id, object: 'invoice', subscription: subId, customer: 'cus_x', currency: 'brl', amount_paid: 29900, amount_due: 29900, ...extra });
    await send(evt('invoice.paid', inv('in_1'), now + 1));
    await send(evt('invoice.paid', inv('in_1'), now + 2));
    const p = await api().get('/api/billing/payments').set(auth(owner, storeId));
    expect(p.body.payments).toHaveLength(1);
    expect(p.body.payments[0]).toMatchObject({ amountCents: 29900, status: 'paid' });

    await send(evt('invoice.payment_failed', inv('in_2'), now + 3));
    expect((await api().get('/api/billing/subscription').set(auth(owner, storeId))).body.subscription.status).toBe('past_due');
    const notes = await pool.query("SELECT count(*)::int AS n FROM notifications WHERE store_id = $1 AND type = 'billing'", [storeId]);
    expect(notes.rows[0].n).toBeGreaterThan(0);

    await send(evt('invoice.paid', inv('in_2'), now + 4));
    expect((await api().get('/api/billing/subscription').set(auth(owner, storeId))).body.subscription.status).toBe('active');
    expect((await api().get('/api/billing/payments').set(auth(owner, storeId))).body.payments.some((x: any) => x.status === 'paid')).toBe(true);
  });

  it('assinatura paga: cancelar renovação vai ao Stripe; admin não confirma pagamento online manualmente', async () => {
    const { owner, storeId, priceId, admin } = await setup();
    const subId = `sub_${uniq('s')}`; const now = Math.floor(Date.now() / 1000);
    await send(evt('customer.subscription.created', subObj({ id: subId, storeId, priceId }), now));
    expect((await api().post('/api/billing/cancel').set(auth(owner, storeId))).status).toBeLessThan(300);
    expect(fake.canceled).toContain(subId);
    const portal = await api().post('/api/billing/portal').set(auth(owner, storeId)); expect(portal.status, JSON.stringify(portal.body)).toBe(201);
    // tentar trocar de plano por fora do Stripe é bloqueado
    const free = await api().post('/api/admin/plans').set(auth(admin)).send({ code: uniq('free'), name: 'Gratuito', priceCents: 0 });
    expect((await api().post('/api/billing/subscribe').set(auth(owner, storeId)).send({ planId: free.body.plan.id })).status).toBe(409);
    await send(evt('invoice.paid', { id: 'in_x' + subId, object: 'invoice', subscription: subId, customer: 'cus_x', currency: 'brl', amount_paid: 29900, amount_due: 29900 }, now + 1));
    const pid = (await pool.query("SELECT id FROM payments WHERE store_id = $1", [storeId])).rows[0].id;
    expect((await api().post(`/api/admin/payments/${pid}/mark-paid`).set(auth(admin))).status).toBe(400);
  });

  it('evento com price sem plano vinculado devolve 500 para o Stripe tentar de novo', async () => {
    const { storeId } = await setup();
    const r = await send(evt('customer.subscription.created', subObj({ id: `sub_${uniq('s')}`, storeId, priceId: 'price_desconhecido' })));
    expect(r.status).toBe(500);
    // e o evento não fica marcado como processado (rollback), permitindo o reenvio
    const ev = await pool.query('SELECT 1 FROM stripe_events WHERE id = $1', [r.body?.id ?? 'x']);
    expect(ev.rowCount).toBe(0);
  });
});
