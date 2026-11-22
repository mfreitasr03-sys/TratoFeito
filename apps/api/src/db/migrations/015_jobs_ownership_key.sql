-- S0.2 / PR preparatório (015, B10/P11): segunda camada estrutural da posse de jobs. SOMENTE SCHEMA.
-- Índice de LOCKING, não de unicidade (SYSTEM_ARCHITECTURE §2.2.1): `id` já é chave primária, então a tupla é única por
-- construção e o índice nunca rejeita linha nem produz 23505. Com ele, `status` e `lease_token` passam a ser colunas-chave,
-- e todo UPDATE que ALTERE uma delas pega FOR UPDATE (em vez de FOR NO KEY UPDATE), que conflita com FOR KEY SHARE.
-- Definição exata e obrigatória: btree simples, sem INCLUDE, sem WHERE, sem expressões, sem NULLS NOT DISTINCT, sem constraint.
-- Não usar IF NOT EXISTS: um índice avulso com o mesmo nome faz a migration falhar com 42P07 (visível), nunca é aceito em silêncio.
-- Roda na transação do `migrate`. CREATE INDEX pega lock SHARE em `jobs`; o lock_timeout limita a espera a 5 s:
-- 55P03 → ROLLBACK completo, nada registrado em schema_migrations → repetir fora de pico. Sem CONCURRENTLY (não cabe em transação).
SET LOCAL lock_timeout = '5s';
CREATE UNIQUE INDEX jobs_ownership_key_uq ON jobs USING btree (id, status, lease_token);
