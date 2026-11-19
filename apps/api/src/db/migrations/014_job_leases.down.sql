-- Reverte a 014: remove somente o índice e as cinco colunas novas. Perde apenas valores gravados depois da 014 (nenhum antes do PR 2).
-- Só execute depois de retirar API e worker que usem estas colunas (o código de lease, quando existir, depende delas).
ALTER TABLE market_ingestion_runs
  DROP COLUMN job_lease_token,
  DROP COLUMN job_id;
DROP INDEX IF EXISTS jobs_lease_expiry_idx;
ALTER TABLE jobs
  DROP COLUMN claimed_at,
  DROP COLUMN lease_expires_at,
  DROP COLUMN lease_token;
