-- Radar de Mercado: análises aprofundadas (PR 5). Cada análise é um retrato salvo (result) do mercado no momento do pedido,
-- pertence a UMA loja e referencia o lançamento de crédito (quando houver) para rastreabilidade. Reversível: 010_market_analyses.down.sql.
CREATE TABLE market_analyses (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  created_by      uuid NOT NULL REFERENCES users(id),
  params          jsonb NOT NULL,
  result          jsonb NOT NULL,
  credit_entry_id uuid REFERENCES credit_ledger(id),
  idempotency_key text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, idempotency_key)
);
CREATE INDEX market_analyses_store_idx ON market_analyses (store_id, created_at DESC);
