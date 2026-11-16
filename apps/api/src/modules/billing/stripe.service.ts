import type Stripe from 'stripe';
import { env } from '../../config/env.js';
import { one, query, withTransaction } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { notify } from '../../shared/notifications.js';
import { gateway } from '../../shared/payment-gateway.js';

const webUrl = () => env.WEB_URL.replace(/\/$/, '');
const sec = (v: unknown) => (typeof v === 'number' ? new Date(v * 1000) : null);

// Estados do Stripe → estados locais. `incomplete` (1º pagamento ainda não confirmado) não vira assinatura.
const STATUS: Record<string, 'active' | 'trialing' | 'past_due' | 'canceled' | null> = {
  active: 'active', trialing: 'trialing', past_due: 'past_due', unpaid: 'past_due', paused: 'past_due',
  canceled: 'canceled', incomplete_expired: 'canceled', incomplete: null,
};

// ---------- Checkout e portal (chamados pelo proprietário da loja) ----------

async function customerFor(storeId: string, actorId: string): Promise<string> {
  const existing = await one<{ stripe_customer_id: string }>('SELECT stripe_customer_id FROM billing_customers WHERE store_id = $1', [storeId]);
  if (existing) return existing.stripe_customer_id;
  const info = await one<any>(
    `SELECT s.name AS store, u.email, u.name FROM stores s, users u WHERE s.id = $1 AND u.id = $2`, [storeId, actorId]);
  if (!info) throw notFound('Loja não encontrada');
  const id = await gateway().createCustomer({ email: info.email, name: info.store, storeId });
  await query('INSERT INTO billing_customers (store_id, stripe_customer_id) VALUES ($1,$2) ON CONFLICT (store_id) DO NOTHING', [storeId, id]);
  // Em corrida entre duas requisições vale o primeiro registro gravado.
  return (await one<{ stripe_customer_id: string }>('SELECT stripe_customer_id FROM billing_customers WHERE store_id = $1', [storeId]))!.stripe_customer_id;
}

export async function createCheckout(storeId: string, planId: string, actorId: string) {
  if (!gateway().enabled) throw badRequest('Pagamento online não está configurado nesta instalação.');
  const plan = await one<any>('SELECT * FROM plans WHERE id = $1 AND is_active', [planId]);
  if (!plan) throw notFound('Plano não encontrado');
  if (plan.price_cents === 0) throw badRequest('Plano gratuito não passa pelo checkout.');
  if (!plan.stripe_price_id) throw badRequest('Este plano ainda não está disponível para pagamento online.');
  const live = await one<any>(`SELECT stripe_subscription_id FROM subscriptions WHERE store_id = $1 AND status <> 'canceled' AND stripe_subscription_id IS NOT NULL`, [storeId]);
  if (live) throw conflict('A loja já possui uma assinatura paga. Use "Gerenciar pagamento" para trocar de plano ou de cartão.');
  const customerId = await customerFor(storeId, actorId);
  const out = await gateway().createCheckoutSession({
    customerId, priceId: plan.stripe_price_id, storeId, planId: plan.id,
    successUrl: `${webUrl()}/lojista/assinatura?checkout=success`,
    cancelUrl: `${webUrl()}/lojista/assinatura?checkout=cancel`,
  });
  await audit({ actorId, storeId, action: 'billing.checkout_started', entityType: 'plan', entityId: plan.id, data: { planCode: plan.code } });
  return out;
}

export async function createPortal(storeId: string, actorId: string) {
  if (!gateway().enabled) throw badRequest('Pagamento online não está configurado nesta instalação.');
  const c = await one<{ stripe_customer_id: string }>('SELECT stripe_customer_id FROM billing_customers WHERE store_id = $1', [storeId]);
  if (!c) throw badRequest('Esta loja ainda não possui assinatura paga para gerenciar.');
  const out = await gateway().createPortalSession({ customerId: c.stripe_customer_id, returnUrl: `${webUrl()}/lojista/assinatura` });
  await audit({ actorId, storeId, action: 'billing.portal_opened' });
  return out;
}

/** Valida que o Price do Stripe corresponde ao plano (valor, moeda e periodicidade), evitando cobrar diferente do exibido. */
export async function assertPriceMatchesPlan(priceId: string, plan: { priceCents: number; currency: string; billingInterval: string }) {
  if (!gateway().enabled) throw badRequest('Configure STRIPE_SECRET_KEY antes de vincular um preço do Stripe.');
  let p;
  try { p = await gateway().retrievePrice(priceId); } catch { throw badRequest('Price não encontrado no Stripe (confira o ID e se a chave é do mesmo ambiente: teste ou produção).'); }
  if (!p.active) throw badRequest('O Price informado está arquivado no Stripe.');
  if (p.type !== 'recurring') throw badRequest('O Price informado não é recorrente.');
  if (p.unitAmount !== plan.priceCents) throw badRequest(`Valor divergente: o plano custa ${plan.priceCents} centavos e o Price do Stripe ${p.unitAmount}.`);
  if (p.currency.toLowerCase() !== plan.currency.toLowerCase()) throw badRequest('Moeda do Price diferente da moeda do plano.');
  if (p.interval !== plan.billingInterval) throw badRequest('Periodicidade do Price diferente da do plano.');
}

// ---------- Webhook ----------

async function resolveStore(db: Queryable, metaStoreId: unknown, customer: unknown): Promise<string | null> {
  if (typeof metaStoreId === 'string') {
    const s = await one<{ id: string }>('SELECT id FROM stores WHERE id::text = $1', [metaStoreId], db);
    if (s) return s.id;
  }
  const cid = typeof customer === 'string' ? customer : (customer as any)?.id;
  if (!cid) return null;
  return (await one<{ store_id: string }>('SELECT store_id FROM billing_customers WHERE stripe_customer_id = $1', [cid], db))?.store_id ?? null;
}

async function notifyBillingAdmins(db: Queryable, storeId: string, title: string, body: string) {
  const rows = await query<{ user_id: string }>(
    `SELECT user_id FROM store_members WHERE store_id = $1 AND status = 'active' AND role IN ('owner','manager')`, [storeId], db);
  for (const r of rows) await notify({ userId: r.user_id, storeId, type: 'billing', title, body }, db);
}

async function syncSubscription(db: Queryable, event: Stripe.Event, sub: any) {
  const status = STATUS[sub.status] ?? null;
  if (!status) return;
  const storeId = await resolveStore(db, sub.metadata?.storeId, sub.customer);
  if (!storeId) { logger.warn({ eventId: event.id, subscription: sub.id }, 'assinatura Stripe sem loja correspondente — ignorada'); return; }

  // Garante o vínculo loja↔cliente Stripe (o portal depende dele), mesmo se checkout.session.completed não chegou antes.
  const custId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id;
  if (custId) await query('INSERT INTO billing_customers (store_id, stripe_customer_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [storeId, custId], db);

  const item = sub.items?.data?.[0];
  const priceId: string | undefined = item?.price?.id;
  const plan = (priceId && await one<any>('SELECT * FROM plans WHERE stripe_price_id = $1', [priceId], db))
    || (sub.metadata?.planId && await one<any>('SELECT * FROM plans WHERE id::text = $1', [sub.metadata.planId], db));
  // Erro proposital: o Stripe repete o evento depois que o administrador vincular o Price ao plano.
  if (!plan) throw new Error(`Nenhum plano vinculado ao price ${priceId ?? '(vazio)'} (evento ${event.id})`);

  const evAt = new Date(event.created * 1000);
  const existing = await one<any>('SELECT * FROM subscriptions WHERE stripe_subscription_id = $1', [sub.id], db);
  if (existing?.stripe_event_at && evAt < new Date(existing.stripe_event_at)) return;       // evento antigo chegou depois
  if (existing?.status === 'canceled' && status !== 'canceled') return;                      // cancelada é estado final
  if (!existing && status === 'canceled') return;                                            // nada a cancelar

  if (status !== 'canceled') {
    // Uma loja só tem uma assinatura viva: encerra a anterior (gratuita/manual/outra) ao ativar esta.
    await query(`UPDATE subscriptions SET status = 'canceled', updated_at = now()
                  WHERE store_id = $1 AND status <> 'canceled' AND stripe_subscription_id IS DISTINCT FROM $2`, [storeId, sub.id], db);
  }
  const start = sec(sub.current_period_start) ?? sec(item?.current_period_start) ?? new Date();
  const end = sec(sub.current_period_end) ?? sec(item?.current_period_end) ?? start;
  const saved = await one<any>(
    `INSERT INTO subscriptions (store_id, plan_id, status, current_period_start, current_period_end, cancel_at_period_end, stripe_subscription_id, stripe_event_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (stripe_subscription_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = EXCLUDED.status,
       current_period_start = EXCLUDED.current_period_start, current_period_end = EXCLUDED.current_period_end,
       cancel_at_period_end = EXCLUDED.cancel_at_period_end, stripe_event_at = EXCLUDED.stripe_event_at, updated_at = now()
     RETURNING *`,
    [storeId, plan.id, status, start, end, Boolean(sub.cancel_at_period_end || sub.cancel_at), sub.id, evAt], db);
  await audit({ storeId, action: 'subscription.stripe_sync', entityType: 'subscription', entityId: saved.id, data: { eventId: event.id, type: event.type, status, planCode: plan.code } }, db);
  if (status === 'past_due' && existing?.status !== 'past_due') {
    await notifyBillingAdmins(db, storeId, 'Pagamento da assinatura pendente', 'Não conseguimos cobrar sua assinatura. Atualize a forma de pagamento em Assinatura > Gerenciar pagamento.');
  }
}

const invoiceSubscriptionId = (inv: any): string | null => {
  const s = inv.subscription ?? inv.parent?.subscription_details?.subscription;
  return typeof s === 'string' ? s : s?.id ?? null;
};

async function recordInvoice(db: Queryable, event: Stripe.Event, inv: any, paid: boolean) {
  const subId = invoiceSubscriptionId(inv);
  const local = subId ? await one<any>('SELECT id, store_id FROM subscriptions WHERE stripe_subscription_id = $1', [subId], db) : null;
  const storeId = local?.store_id ?? await resolveStore(db, inv.subscription_details?.metadata?.storeId ?? inv.parent?.subscription_details?.metadata?.storeId, inv.customer);
  if (!storeId) { logger.warn({ eventId: event.id, invoice: inv.id }, 'fatura Stripe sem loja correspondente — ignorada'); return; }
  await query(
    `INSERT INTO payments (subscription_id, store_id, amount_cents, currency, status, provider, provider_ref, paid_at)
     VALUES ($1,$2,$3,$4,$5,'stripe',$6,$7)
     ON CONFLICT (provider, provider_ref) WHERE provider_ref IS NOT NULL DO UPDATE SET
       status = CASE WHEN payments.status = 'paid' THEN 'paid' ELSE EXCLUDED.status END,
       amount_cents = EXCLUDED.amount_cents, paid_at = COALESCE(payments.paid_at, EXCLUDED.paid_at),
       subscription_id = COALESCE(payments.subscription_id, EXCLUDED.subscription_id)`,
    [local?.id ?? null, storeId, paid ? inv.amount_paid : inv.amount_due, String(inv.currency ?? 'brl').toUpperCase(), paid ? 'paid' : 'failed', inv.id,
      paid ? (sec(inv.status_transitions?.paid_at) ?? new Date()) : null], db);
  if (!subId) return;
  if (paid) {
    await query(`UPDATE subscriptions SET status = 'active', updated_at = now() WHERE stripe_subscription_id = $1 AND status = 'past_due'`, [subId], db);
  } else {
    const r = await query(`UPDATE subscriptions SET status = 'past_due', updated_at = now() WHERE stripe_subscription_id = $1 AND status IN ('active','trialing') RETURNING id`, [subId], db);
    if (r.length) await notifyBillingAdmins(db, storeId, 'Falha no pagamento da assinatura', 'A cobrança mais recente não foi aprovada. Atualize a forma de pagamento para não perder o acesso aos recursos.');
  }
}

/** Processa um evento já verificado. Idempotente: o mesmo evento nunca é aplicado duas vezes. */
export async function handleStripeEvent(event: Stripe.Event): Promise<'processed' | 'duplicate'> {
  return withTransaction(async (db) => {
    const first = await one(`INSERT INTO stripe_events (id, type) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING RETURNING id`, [event.id, event.type], db);
    if (!first) return 'duplicate' as const;
    const obj: any = event.data.object;
    switch (event.type) {
      case 'checkout.session.completed': {
        const storeId = await resolveStore(db, obj.client_reference_id, obj.customer);
        const cid = typeof obj.customer === 'string' ? obj.customer : obj.customer?.id;
        if (storeId && cid) await query('INSERT INTO billing_customers (store_id, stripe_customer_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [storeId, cid], db);
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await syncSubscription(db, event, obj);
        break;
      case 'invoice.paid':
        await recordInvoice(db, event, obj, true);
        break;
      case 'invoice.payment_failed':
        await recordInvoice(db, event, obj, false);
        break;
      default:
        break; // eventos não tratados são aceitos (200) para o Stripe não reenviar
    }
    await query('UPDATE stripe_events SET processed_at = now() WHERE id = $1', [event.id], db);
    return 'processed' as const;
  });
}
