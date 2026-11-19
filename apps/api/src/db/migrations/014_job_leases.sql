-- S0.2 / PR 1: colunas para posse (lease) de jobs e vínculo run → job. SOMENTE SCHEMA.
-- ADITIVA: colunas anuláveis, sem default, sem backfill, sem constraints nem FK novas. Nenhum comportamento muda nesta migration:
-- nada no código lê ou grava estas colunas ainda (heartbeat, fencing e recuperação chegam em PRs posteriores).
-- NULL significa "registro anterior à 014 / sem lease": jobs e runs existentes continuam válidos e seguem as regras atuais.

-- Job: token de posse gerado a cada reivindicação, fim do lease vigente e instante da reivindicação (duração = finished_at - claimed_at).
ALTER TABLE jobs
  ADD COLUMN lease_token uuid NULL,
  ADD COLUMN lease_expires_at timestamptz NULL,
  ADD COLUMN claimed_at timestamptz NULL;

-- Índice parcial: a recuperação só olha jobs em execução (poucos), então o índice permanece minúsculo.
CREATE INDEX jobs_lease_expiry_idx ON jobs (lease_expires_at) WHERE status = 'running';

-- Execução de ingestão: job e token de posse que a criaram. SEM foreign key (decisão): `jobs` é limpa após 14 dias (jobs.cleanup)
-- e o histórico da execução não pode depender da vida do job. NULL = execução fora de job ou anterior à 014.
ALTER TABLE market_ingestion_runs
  ADD COLUMN job_id uuid NULL,
  ADD COLUMN job_lease_token uuid NULL;
