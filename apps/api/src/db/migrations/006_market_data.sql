-- Radar de Mercado, camada de dados (PR 1). Reversível: ver 006_market_data.down.sql.
-- Nenhuma tabela aqui guarda dado pessoal de vendedores nem de compradores.

CREATE TABLE market_sources (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                     text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9_-]{2,40}$'),
  name                     text NOT NULL,
  kind                     text NOT NULL CHECK (kind IN ('internal','api_provider','partner_feed')),
  -- Trava jurídica: a coleta só roda com termos aprovados por um administrador, com referência documental.
  terms_status             text NOT NULL DEFAULT 'unverified' CHECK (terms_status IN ('unverified','approved','restricted')),
  terms_reference          text,
  terms_approved_by        uuid REFERENCES users(id),
  terms_approved_at        timestamptz,
  -- O que o contrato permite fazer com os dados desta fonte.
  allowed_uses             jsonb NOT NULL DEFAULT '{"store":false,"display":false,"aggregate":false,"redistribute":false}',
  enabled                  boolean NOT NULL DEFAULT false,
  ingest_interval_seconds  int NOT NULL DEFAULT 21600 CHECK (ingest_interval_seconds >= 60),
  -- Quantas coletas COMPLETAS seguidas sem ver o anúncio até marcá-lo como "não observado".
  missed_runs_threshold    int NOT NULL DEFAULT 3 CHECK (missed_runs_threshold >= 1),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- Fonte interna: os anúncios do próprio Trato Feito (dado nosso, uso autorizado). Não é dado fictício.
INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, terms_approved_at, allowed_uses, enabled, missed_runs_threshold)
VALUES ('tratofeito', 'Anúncios do Trato Feito', 'internal', 'approved', 'Dados próprios da plataforma', now(),
        '{"store":true,"display":true,"aggregate":true,"redistribute":false}', true, 1);

CREATE TABLE vehicle_catalog (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category    text NOT NULL CHECK (category IN ('car','motorcycle')),
  brand_key   text NOT NULL,
  model_key   text NOT NULL,
  brand       text NOT NULL,   -- primeira grafia observada
  model       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (category, brand_key, model_key)
);

-- Apelidos → chave canônica (ex.: grafias diferentes da mesma marca). Começa vazio; é preenchido com dados reais.
CREATE TABLE catalog_aliases (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           text NOT NULL CHECK (kind IN ('brand','model')),
  brand_key      text NOT NULL DEFAULT '',   -- escopo da marca (obrigatório para kind = model)
  alias_key      text NOT NULL,
  canonical_key  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, brand_key, alias_key),
  CHECK (alias_key <> canonical_key)
);

CREATE TABLE market_ingestion_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id      uuid NOT NULL REFERENCES market_sources(id) ON DELETE CASCADE,
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','partial','failed')),
  complete       boolean NOT NULL DEFAULT false,   -- true = a fonte foi percorrida inteira (habilita contar "não visto")
  started_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  seen_count     int NOT NULL DEFAULT 0,
  created_count  int NOT NULL DEFAULT 0,
  updated_count  int NOT NULL DEFAULT 0,
  price_changes  int NOT NULL DEFAULT 0,
  rejected_count int NOT NULL DEFAULT 0,
  error_code     text,
  error_message  text
);
CREATE UNIQUE INDEX market_runs_one_running_uq ON market_ingestion_runs (source_id) WHERE status = 'running';
CREATE INDEX market_runs_source_idx ON market_ingestion_runs (source_id, started_at DESC);

CREATE TABLE market_listings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id           uuid NOT NULL REFERENCES market_sources(id) ON DELETE CASCADE,
  external_id         text NOT NULL,
  category            text NOT NULL CHECK (category IN ('car','motorcycle')),
  brand_key           text NOT NULL,
  model_key           text NOT NULL,
  version_key         text,
  brand               text NOT NULL,
  model               text NOT NULL,
  version             text,
  manufacture_year    int  NOT NULL,
  model_year          int  NOT NULL,
  mileage             int  NOT NULL CHECK (mileage >= 0),
  fuel                text CHECK (fuel IN ('gasoline','ethanol','flex','diesel','electric','hybrid')),
  transmission        text CHECK (transmission IN ('manual','automatic','cvt','automated')),
  state               text,
  city                text,
  seller_type         text NOT NULL DEFAULT 'unknown' CHECK (seller_type IN ('dealer','private','unknown')),
  price_cents         bigint NOT NULL CHECK (price_cents > 0),
  -- Estado OBSERVADO. "not_seen" significa apenas "não apareceu nas últimas coletas": não é venda.
  observed_status     text NOT NULL DEFAULT 'observed' CHECK (observed_status IN ('observed','not_seen')),
  missed_runs         int NOT NULL DEFAULT 0,
  fingerprint         text NOT NULL,
  duplicate_group_id  uuid,   -- anúncios PROVÁVEIS duplicados entre fontes; não funde registros
  ref_vehicle_id      uuid REFERENCES vehicles(id) ON DELETE SET NULL,   -- só na fonte interna
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, external_id)
);
CREATE INDEX market_listings_segment_idx ON market_listings (category, brand_key, model_key, model_year) WHERE observed_status = 'observed';
CREATE INDEX market_listings_fingerprint_idx ON market_listings (fingerprint);
CREATE INDEX market_listings_group_idx ON market_listings (duplicate_group_id) WHERE duplicate_group_id IS NOT NULL;

CREATE TABLE market_listing_changes (
  id           bigserial PRIMARY KEY,
  listing_id   uuid NOT NULL REFERENCES market_listings(id) ON DELETE CASCADE,
  run_id       uuid REFERENCES market_ingestion_runs(id) ON DELETE SET NULL,
  type         text NOT NULL CHECK (type IN ('first_seen','price','availability','attributes')),
  old_value    jsonb,
  new_value    jsonb,
  observed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX market_changes_listing_idx ON market_listing_changes (listing_id, observed_at DESC);

-- Histórico é append-only: alterações em registros já gravados são recusadas.
CREATE FUNCTION market_changes_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'market_listing_changes é append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER market_changes_no_update BEFORE UPDATE ON market_listing_changes
  FOR EACH ROW EXECUTE FUNCTION market_changes_immutable();
