-- Radar de Mercado, oportunidades e alertas (PR 4). Reversível: ver 008_market_alerts.down.sql.
-- Regras e alertas são SEMPRE de uma loja (store_id): nenhuma loja lê regras ou alertas de outra.
-- Nenhum dado de comprador é gravado aqui; os alertas guardam só indicadores agregados.

CREATE TABLE market_alert_rules (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id       uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  created_by     uuid NOT NULL REFERENCES users(id),
  type           text NOT NULL CHECK (type IN ('price_variation','interest_up','new_opportunities','supply_demand')),
  category       text NOT NULL CHECK (category IN ('car','motorcycle')),
  brand_key      text NOT NULL,
  model_key      text NOT NULL,
  brand          text NOT NULL,   -- rótulos para exibição (do catálogo)
  model          text NOT NULL,
  state          text,            -- null = todas as regiões com dados
  threshold_pct  numeric CHECK (threshold_pct > 0 AND threshold_pct <= 500),   -- null = usa o padrão do Radar
  enabled        boolean NOT NULL DEFAULT true,
  last_evaluated_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX market_alert_rules_uq ON market_alert_rules (store_id, type, category, brand_key, model_key, COALESCE(state, ''));
CREATE INDEX market_alert_rules_enabled_idx ON market_alert_rules (enabled) WHERE enabled;

CREATE TABLE market_alerts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id    uuid NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  rule_id     uuid NOT NULL REFERENCES market_alert_rules(id) ON DELETE CASCADE,
  type        text NOT NULL,
  title       text NOT NULL,
  body        text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}',   -- indicador agregado que motivou o alerta (fonte, período, amostra, confiabilidade)
  dedup_key   text NOT NULL,                 -- evita alerta repetido do mesmo fato (ex.: variação do dia)
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule_id, dedup_key)
);
CREATE INDEX market_alerts_store_idx ON market_alerts (store_id, created_at DESC);
