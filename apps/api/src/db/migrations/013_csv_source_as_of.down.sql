-- Reverte a 013: remove somente as seis colunas novas. Perde apenas dados de referência temporal gravados depois da 013.
ALTER TABLE market_feed_uploads
  DROP COLUMN prior_reference,
  DROP COLUMN regressive;
ALTER TABLE market_listings
  DROP COLUMN first_source_as_of,
  DROP COLUMN source_as_of;
ALTER TABLE market_ingestion_runs
  DROP COLUMN feed_upload_id,
  DROP COLUMN source_as_of;
