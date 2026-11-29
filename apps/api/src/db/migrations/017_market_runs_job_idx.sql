-- S0.2 / PR 4 (H1; ROADMAP, linha do PR 4; SYSTEM_ARCHITECTURE §5.3 e §5.4): índice da correlação run → job. SOMENTE SCHEMA.
-- Usado pela guarda F-03 da TX1 (runs confirmadas do mesmo job_id) e pela guarda de retenção do jobs.cleanup (P12).
-- Índice NÃO único, btree simples sobre job_id, sem WHERE, sem INCLUDE, sem expressões: não torna job_id coluna-chave de
-- constraint, não rejeita linha e não muda os locks de R (a guarda lê sem lock; SA §5.4, item 3). Runs com job_id nulo (caminho D
-- e anteriores ao PR 4) entram no índice e nunca casam com `job_id = $job`.
-- Não usar IF NOT EXISTS: um índice avulso com o mesmo nome faz a migration falhar com 42P07 (visível), nunca é aceito em silêncio.
-- Roda na transação do `migrate`. CREATE INDEX pega lock SHARE em market_ingestion_runs (bloqueia escritas durante a criação);
-- o lock_timeout limita a espera a 5 s: 55P03 → ROLLBACK completo, nada registrado em schema_migrations → repetir fora de pico.
-- Sem CONCURRENTLY (decisão D4-2: não cabe em transação; a tabela é pequena até a retirada da D-5; DEPLOYMENT registra a
-- decisão para produção).
SET LOCAL lock_timeout = '5s';
CREATE INDEX market_runs_job_idx ON market_ingestion_runs USING btree (job_id);
