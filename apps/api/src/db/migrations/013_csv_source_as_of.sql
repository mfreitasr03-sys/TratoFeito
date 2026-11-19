-- S0.1: referência temporal declarada pela fonte (feeds CSV), separada do momento de recebimento.
-- ADITIVA: só colunas anuláveis (ou com default constante). Sem backfill, sem índice novo, sem alterar constraints nem registros existentes.
-- Nunca inferir `source_as_of` de now(), ingested_at ou last_seen_at: NULL significa "a fonte não declarou referência".

-- Execução: a referência declarada pelo upload que a originou e o vínculo inequívoco com esse upload (também em retries).
-- FK circular com market_feed_uploads.run_id (execução mais recente do upload): válida; as duas usam SET NULL.
-- Sem índice na FK (decisão desta migration): excluir um upload faz uma varredura em market_ingestion_runs, tabela pequena.
ALTER TABLE market_ingestion_runs
  ADD COLUMN source_as_of date NULL,
  ADD COLUMN feed_upload_id uuid NULL REFERENCES market_feed_uploads(id) ON DELETE SET NULL;

-- Anúncio: maior referência declarada por qualquer arquivo em que foi visto disponível (monotônica) e a primeira referência conhecida
-- (imutável depois de preenchida; NÃO é a menor data cronológica). last_seen_at/first_seen_at mantêm a semântica de recebimento.
ALTER TABLE market_listings
  ADD COLUMN source_as_of date NULL,
  ADD COLUMN first_source_as_of date NULL;

-- Upload: `as_of` continua sendo a trilha de auditoria da data declarada. `regressive` marca referência menor que a marca d'água de
-- execuções bem-sucedidas da fonte; `prior_reference` guarda essa marca d'água vigente na reivindicação. O default false não é data estimada.
ALTER TABLE market_feed_uploads
  ADD COLUMN regressive boolean NOT NULL DEFAULT false,
  ADD COLUMN prior_reference date NULL;
