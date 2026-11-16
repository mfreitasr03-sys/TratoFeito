-- Radar de Mercado, indicadores (PR 2). Reversível: ver 007_market_indicators.down.sql.

-- Parâmetros ajustáveis pelo admin (amostras mínimas, janela de tendência, privacidade...). Sem linha = padrão do código.
CREATE TABLE market_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_by  uuid REFERENCES users(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Retrato diário por modelo e região ('BR' = todas as regiões com dados; ou a UF). Só serve de base de comparação
-- para variações: os indicadores atuais são calculados ao vivo a partir de market_listings.
CREATE TABLE market_aggregates (
  id                 bigserial PRIMARY KEY,
  snapshot_date      date NOT NULL,
  category           text NOT NULL,
  brand_key          text NOT NULL,
  model_key          text NOT NULL,
  region             text NOT NULL,
  n                  int NOT NULL,
  excluded_outliers  int NOT NULL DEFAULT 0,
  median_cents       bigint,   -- nulos quando a amostra era insuficiente no dia
  p25_cents          bigint,
  p75_cents          bigint,
  min_cents          bigint,
  max_cents          bigint,
  source_ids         uuid[] NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (snapshot_date, category, brand_key, model_key, region)
);
CREATE INDEX market_aggregates_lookup_idx ON market_aggregates (category, brand_key, model_key, region, snapshot_date DESC);

-- Janelas de interesse agregado percorrem interest_events por data.
CREATE INDEX interest_events_created_idx ON interest_events (created_at);
