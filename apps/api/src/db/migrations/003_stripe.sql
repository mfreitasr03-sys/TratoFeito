-- Integração Stripe: planos ligados a um Price do Stripe, cliente por loja, eventos idempotentes.
ALTER TABLE plans ADD COLUMN stripe_price_id text UNIQUE;

ALTER TABLE subscriptions
  ADD COLUMN stripe_subscription_id text UNIQUE,
  ADD COLUMN stripe_event_at timestamptz;   -- instante do último evento aplicado (descarta eventos fora de ordem)

CREATE TABLE billing_customers (
  store_id           uuid PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL UNIQUE,
  created_at         timestamptz NOT NULL DEFAULT now()
);

-- Um mesmo pagamento do provedor nunca é registrado duas vezes.
CREATE UNIQUE INDEX payments_provider_ref_uq ON payments (provider, provider_ref) WHERE provider_ref IS NOT NULL;

-- Idempotência dos webhooks: cada evento do Stripe é processado uma única vez.
CREATE TABLE stripe_events (
  id           text PRIMARY KEY,
  type         text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
