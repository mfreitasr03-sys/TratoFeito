import Stripe from 'stripe';
import { env } from '../config/env.js';

export interface PriceInfo { id: string; active: boolean; type: string; currency: string; unitAmount: number | null; interval: string | null }

/**
 * Fronteira com o provedor de pagamento. Todo o resto do sistema fala com esta interface;
 * trocar de provedor (ou simular nos testes) não toca nas regras de negócio.
 */
export interface PaymentGateway {
  readonly enabled: boolean;
  createCustomer(p: { email: string; name: string; storeId: string }): Promise<string>;
  createCheckoutSession(p: { customerId: string; priceId: string; storeId: string; planId: string; successUrl: string; cancelUrl: string }): Promise<{ url: string }>;
  createPortalSession(p: { customerId: string; returnUrl: string }): Promise<{ url: string }>;
  retrievePrice(priceId: string): Promise<PriceInfo>;
  setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean): Promise<void>;
  /** Valida a assinatura do webhook sobre o corpo BRUTO e devolve o evento. Lança erro se inválida. */
  verifyWebhook(rawBody: Buffer, signature: string): Stripe.Event;
}

export class StripeGateway implements PaymentGateway {
  readonly enabled = true;
  protected stripe: Stripe;
  constructor(secretKey: string, private webhookSecret: string) { this.stripe = new Stripe(secretKey); }

  async createCustomer(p: { email: string; name: string; storeId: string }) {
    const c = await this.stripe.customers.create({ email: p.email, name: p.name, metadata: { storeId: p.storeId } });
    return c.id;
  }

  async createCheckoutSession(p: { customerId: string; priceId: string; storeId: string; planId: string; successUrl: string; cancelUrl: string }) {
    const s = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: p.customerId,
      client_reference_id: p.storeId,
      line_items: [{ price: p.priceId, quantity: 1 }],
      // O metadata na assinatura é o que liga o evento do webhook à loja e ao plano.
      subscription_data: { metadata: { storeId: p.storeId, planId: p.planId } },
      success_url: p.successUrl,
      cancel_url: p.cancelUrl,
      locale: 'pt-BR',
      allow_promotion_codes: true,
    });
    if (!s.url) throw new Error('Stripe não devolveu a URL do checkout');
    return { url: s.url };
  }

  async createPortalSession(p: { customerId: string; returnUrl: string }) {
    const s = await this.stripe.billingPortal.sessions.create({ customer: p.customerId, return_url: p.returnUrl });
    return { url: s.url };
  }

  async retrievePrice(priceId: string): Promise<PriceInfo> {
    const pr = await this.stripe.prices.retrieve(priceId);
    return { id: pr.id, active: pr.active, type: pr.type, currency: pr.currency, unitAmount: pr.unit_amount, interval: pr.recurring?.interval ?? null };
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean) {
    await this.stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: cancel });
  }

  verifyWebhook(rawBody: Buffer, signature: string) {
    return this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
  }
}

class DisabledGateway implements PaymentGateway {
  readonly enabled = false;
  private no(): never { throw new Error('Pagamentos online não configurados (STRIPE_SECRET_KEY).'); }
  createCustomer(): Promise<string> { return this.no(); }
  createCheckoutSession(): Promise<{ url: string }> { return this.no(); }
  createPortalSession(): Promise<{ url: string }> { return this.no(); }
  retrievePrice(): Promise<PriceInfo> { return this.no(); }
  setCancelAtPeriodEnd(): Promise<void> { return this.no(); }
  verifyWebhook(): Stripe.Event { return this.no(); }
}

let current: PaymentGateway = env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET
  ? new StripeGateway(env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET)
  : new DisabledGateway();

export const gateway = () => current;
/** Somente para testes: injeta um gateway alternativo. */
export const setGateway = (g: PaymentGateway | null) => { current = g ?? new DisabledGateway(); };
