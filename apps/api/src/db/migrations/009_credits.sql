-- Créditos (PR 3). Política configurável: nenhum preço, limite ou modo fica no código.
-- Reversível: ver 009_credits.down.sql. O extrato (credit_ledger) é a fonte da verdade; credit_wallets.balance é o saldo atual (nunca negativo).

CREATE TABLE credit_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Custo (em créditos) por ação. Ações são definidas no código (rótulo); o custo vem daqui. Sem linha = custo 0, habilitada.
CREATE TABLE credit_actions (
  code       text PRIMARY KEY,
  cost       int NOT NULL DEFAULT 0 CHECK (cost >= 0),
  enabled    boolean NOT NULL DEFAULT true,
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Créditos concedidos por período de assinatura, por plano. Sem linha = vale a concessão padrão da política.
CREATE TABLE credit_plan_grants (
  plan_id    uuid PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  credits    int NOT NULL CHECK (credits >= 0),
  updated_by uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE credit_wallets (
  store_id   uuid PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
  balance    bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE credit_ledger (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('grant','adjustment','consume','refund','metered')),
  amount          bigint NOT NULL,          -- efeito no saldo (+ entra, - sai); 0 em 'metered'
  would_cost      int,                      -- quanto custaria pela política vigente (preenchido em consume/metered)
  action          text,
  user_id         uuid REFERENCES users(id),
  idempotency_key text,
  reason          text,
  metadata        jsonb NOT NULL DEFAULT '{}',
  balance_after   bigint NOT NULL,
  refund_of       uuid REFERENCES credit_ledger(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'metered' AND amount = 0) OR (kind = 'consume' AND amount < 0) OR (kind IN ('grant','refund') AND amount > 0) OR (kind = 'adjustment' AND amount <> 0)),
  UNIQUE (store_id, idempotency_key)
);
CREATE UNIQUE INDEX credit_ledger_one_refund ON credit_ledger (refund_of) WHERE refund_of IS NOT NULL;
CREATE INDEX credit_ledger_store_idx ON credit_ledger (store_id, created_at DESC);
CREATE INDEX credit_ledger_usage_idx ON credit_ledger (created_at, action) WHERE kind IN ('consume','metered');
