import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, notFound, paymentRequired } from '../../shared/errors.js';
import { gateway } from '../../shared/payment-gateway.js';

export const planSchema = z.object({
  code: z.string().trim().min(2).max(40).regex(/^[a-z0-9_-]+$/, 'Use apenas letras minúsculas, números, - e _'),
  name: z.string().trim().min(2).max(80),
  description: z.string().max(500).optional(),
  priceCents: z.number().int().min(0),
  currency: z.string().length(3).default('BRL'),
  billingInterval: z.enum(['month', 'year']).default('month'),
  maxVehicles: z.number().int().positive().nullable().optional(),
  maxMembers: z.number().int().positive().nullable().optional(),
  maxPhotosPerVehicle: z.number().int().positive().nullable().optional(),
  features: z.array(z.string().max(120)).max(30).default([]),
  isActive: z.boolean().default(true),
  // ID do Price no Stripe (price_...). Valor/moeda/periodicidade são conferidos com o Stripe ao salvar.
  stripePriceId: z.string().trim().regex(/^price_[A-Za-z0-9]+$/, 'ID de preço do Stripe inválido (começa com price_)').nullable().optional(),
});

export const mapPlan = (p: any) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  description: p.description,
  priceCents: p.price_cents,
  currency: p.currency,
  billingInterval: p.billing_interval,
  maxVehicles: p.max_vehicles,
  maxMembers: p.max_members,
  maxPhotosPerVehicle: p.max_photos_per_vehicle,
  features: p.features,
  isActive: p.is_active,
  // true quando o plano pago pode ser contratado pelo checkout do Stripe
  checkoutAvailable: Boolean(p.stripe_price_id) && gateway().enabled,
});

/** Visão do administrador da plataforma: inclui o vínculo com o Stripe. */
export const mapAdminPlan = (p: any) => ({ ...mapPlan(p), stripePriceId: p.stripe_price_id ?? null });

export async function listActivePlans() {
  return (await query('SELECT * FROM plans WHERE is_active ORDER BY price_cents')).map(mapPlan);
}

export async function currentSubscription(storeId: string) {
  return one<any>(
    `SELECT s.*, p.code AS plan_code, p.name AS plan_name, p.price_cents, p.currency, p.billing_interval,
            p.max_vehicles, p.max_members, p.max_photos_per_vehicle, p.features
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.store_id = $1 AND s.status <> 'canceled'`,
    [storeId],
  );
}

type Resource = 'vehicles' | 'members' | 'photos';

/**
 * Aplica os limites do plano contratado. Sem assinatura ativa, não há limite aplicado
 * (período de implantação) — a política de bloqueio é decisão comercial, configurável via planos.
 */
export async function assertWithinLimit(storeId: string, resource: Resource, opts: { vehicleId?: string } = {}) {
  const sub = await currentSubscription(storeId);
  if (!sub) return;
  if (sub.status === 'past_due') throw paymentRequired('Assinatura com pagamento pendente. Regularize para continuar.');
  if (resource === 'vehicles' && sub.max_vehicles != null) {
    const c = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM vehicles WHERE store_id = $1 AND status NOT IN ('sold','archived')`, [storeId]);
    if ((c?.n ?? 0) >= sub.max_vehicles) throw paymentRequired(`Limite de ${sub.max_vehicles} veículos ativos do plano ${sub.plan_name} atingido`);
  }
  if (resource === 'members' && sub.max_members != null) {
    const c = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM store_members WHERE store_id = $1 AND status = 'active'`, [storeId]);
    if ((c?.n ?? 0) >= sub.max_members) throw paymentRequired(`Limite de ${sub.max_members} usuários do plano ${sub.plan_name} atingido`);
  }
  if (resource === 'photos' && sub.max_photos_per_vehicle != null && opts.vehicleId) {
    const c = await one<{ n: number }>('SELECT count(*)::int AS n FROM vehicle_photos WHERE vehicle_id = $1', [opts.vehicleId]);
    if ((c?.n ?? 0) >= sub.max_photos_per_vehicle) throw paymentRequired(`Limite de ${sub.max_photos_per_vehicle} fotos por veículo do plano atingido`);
  }
}

export async function usage(storeId: string) {
  const sub = await currentSubscription(storeId);
  const v = await one<{ n: number }>(`SELECT count(*)::int AS n FROM vehicles WHERE store_id=$1 AND status NOT IN ('sold','archived')`, [storeId]);
  const m = await one<{ n: number }>(`SELECT count(*)::int AS n FROM store_members WHERE store_id=$1 AND status='active'`, [storeId]);
  return {
    paymentProvider: gateway().enabled ? 'stripe' : 'manual',
    managedByStripe: Boolean(sub?.stripe_subscription_id),
    subscription: sub && {
      id: sub.id,
      status: sub.status,
      planCode: sub.plan_code,
      planName: sub.plan_name,
      priceCents: sub.price_cents,
      currency: sub.currency,
      billingInterval: sub.billing_interval,
      currentPeriodStart: sub.current_period_start,
      currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      features: sub.features,
    },
    limits: sub && { vehicles: sub.max_vehicles, members: sub.max_members, photosPerVehicle: sub.max_photos_per_vehicle },
    usage: { vehicles: v?.n ?? 0, members: m?.n ?? 0 },
  };
}

function addInterval(from: Date, interval: string) {
  const d = new Date(from);
  if (interval === 'year') d.setFullYear(d.getFullYear() + 1);
  else d.setMonth(d.getMonth() + 1);
  return d;
}

/**
 * Contratação/troca de plano. Plano gratuito ativa na hora; plano pago cria uma cobrança
 * pendente (o gateway de pagamento ainda não está integrado — ver docs/DEPLOYMENT.md).
 */
export async function subscribe(storeId: string, planId: string, actorId: string) {
  const plan = await one<any>('SELECT * FROM plans WHERE id = $1 AND is_active', [planId]);
  if (!plan) throw notFound('Plano não encontrado');
  // Com Stripe ativo, plano pago só entra pelo checkout (nunca por "contratação" direta sem pagamento).
  if (plan.price_cents > 0 && gateway().enabled) throw badRequest('Planos pagos são contratados pelo checkout seguro.');
  const stripeManaged = await one(`SELECT 1 FROM subscriptions WHERE store_id = $1 AND status <> 'canceled' AND stripe_subscription_id IS NOT NULL`, [storeId]);
  if (stripeManaged) throw conflict('Há uma assinatura paga ativa. Cancele a renovação em "Gerenciar pagamento"; a troca para outro plano fica disponível ao fim do período.');
  return withTransaction(async (db) => {
    await query(`UPDATE subscriptions SET status='canceled', updated_at=now() WHERE store_id=$1 AND status <> 'canceled'`, [storeId], db);
    const free = plan.price_cents === 0;
    const now = new Date();
    const sub = await one<any>(
      `INSERT INTO subscriptions (store_id, plan_id, status, current_period_start, current_period_end)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [storeId, plan.id, free ? 'active' : 'past_due', now, addInterval(now, plan.billing_interval)],
      db,
    );
    const pay = await one<any>(
      `INSERT INTO payments (subscription_id, store_id, amount_cents, currency, status, paid_at)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [sub.id, storeId, plan.price_cents, plan.currency, free ? 'paid' : 'pending', free ? now : null],
      db,
    );
    await audit({ actorId, storeId, action: 'subscription.subscribe', entityType: 'subscription', entityId: sub.id, data: { planCode: plan.code } }, db);
    return { subscription: sub, payment: pay };
  });
}

export async function cancel(storeId: string, actorId: string) {
  const sub = await currentSubscription(storeId);
  if (!sub) throw notFound('Nenhuma assinatura ativa');
  // Assinatura paga: o cancelamento precisa acontecer no Stripe, senão a cobrança continuaria.
  if (sub.stripe_subscription_id) await gateway().setCancelAtPeriodEnd(sub.stripe_subscription_id, true);
  await query('UPDATE subscriptions SET cancel_at_period_end = true, updated_at = now() WHERE id = $1', [sub.id]);
  await audit({ actorId, storeId, action: 'subscription.cancel_requested', entityType: 'subscription', entityId: sub.id });
}

export async function listPayments(storeId: string) {
  return (await query('SELECT * FROM payments WHERE store_id = $1 ORDER BY created_at DESC LIMIT 100', [storeId])).map((p) => ({
    id: p.id, amountCents: p.amount_cents, currency: p.currency, status: p.status, provider: p.provider,
    paidAt: p.paid_at, createdAt: p.created_at,
  }));
}

/** Confirmação de pagamento (feita pelo administrador da plataforma enquanto não há gateway). */
export async function markPaymentPaid(paymentId: string, actorId: string) {
  const p = await one<any>('SELECT * FROM payments WHERE id = $1', [paymentId]);
  if (!p) throw notFound('Pagamento não encontrado');
  if (p.provider !== 'manual') throw badRequest('Pagamentos online são confirmados automaticamente pelo provedor.');
  if (p.status === 'paid') throw conflict('Pagamento já confirmado');
  if (p.status !== 'pending') throw badRequest('Apenas pagamentos pendentes podem ser confirmados');
  await withTransaction(async (db) => {
    await query(`UPDATE payments SET status='paid', paid_at=now() WHERE id=$1`, [paymentId], db);
    if (p.subscription_id) {
      await query(`UPDATE subscriptions SET status='active', updated_at=now() WHERE id=$1 AND status <> 'canceled'`, [p.subscription_id], db);
    }
    await audit({ actorId, storeId: p.store_id, action: 'payment.marked_paid', entityType: 'payment', entityId: paymentId }, db);
  });
}
