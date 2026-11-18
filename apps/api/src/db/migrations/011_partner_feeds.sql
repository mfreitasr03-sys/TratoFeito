-- Radar de Mercado: feeds de parceiros (PR 6). Camada GENÉRICA: qualquer parceiro que envie um arquivo de estoque (CSV) vira uma fonte
-- do tipo partner_feed, com mapeamento de colunas próprio. Nenhum parceiro é tratado de forma especial no código.
-- Reversível: 011_partner_feeds.down.sql.
CREATE TABLE market_feed_configs (
  source_id   uuid PRIMARY KEY REFERENCES market_sources(id) ON DELETE CASCADE,
  delimiter   text NOT NULL DEFAULT 'auto' CHECK (delimiter IN ('auto', ',', ';', E'\t', '|')),
  mapping     jsonb NOT NULL,                       -- campo canônico -> nome da coluna no arquivo do parceiro
  defaults    jsonb NOT NULL DEFAULT '{}',          -- valores usados quando a coluna não existe ou está vazia (category, sellerType, state)
  price_unit  text NOT NULL DEFAULT 'reais' CHECK (price_unit IN ('reais', 'cents')),
  updated_by  uuid REFERENCES users(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Cada arquivo enviado é um retrato COMPLETO do estoque do parceiro naquele momento.
CREATE TABLE market_feed_uploads (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id        uuid NOT NULL REFERENCES market_sources(id) ON DELETE CASCADE,
  uploaded_by      uuid NOT NULL REFERENCES users(id),
  filename         text NOT NULL,
  sha256           text NOT NULL,
  size_bytes       int NOT NULL,
  as_of            date,                            -- data a que o arquivo se refere, informada pelo admin
  status           text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'ingested', 'failed', 'superseded')),
  rows_total       int NOT NULL,
  rows_staged      int NOT NULL,
  rows_skipped     int NOT NULL DEFAULT 0,
  run_id           uuid REFERENCES market_ingestion_runs(id) ON DELETE SET NULL,
  error_message    text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  ingested_at      timestamptz
);
CREATE INDEX market_feed_uploads_source_idx ON market_feed_uploads (source_id, created_at DESC);

-- Linhas aguardando a coleta (só os campos mapeados; colunas não mapeadas nunca são guardadas). Apagadas assim que o arquivo é processado.
CREATE TABLE market_feed_rows (
  upload_id  uuid NOT NULL REFERENCES market_feed_uploads(id) ON DELETE CASCADE,
  row_no     int NOT NULL,
  data       jsonb NOT NULL,
  PRIMARY KEY (upload_id, row_no)
);
