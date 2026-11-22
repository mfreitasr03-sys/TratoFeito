-- Reverte a 016: remove as tabelas da sonda e da evidência e as duas colunas de jobs.
-- DESTRUTIVO: apaga as evidências e zera os contadores de devoluções; um down seguido de up NÃO os recupera.
-- Ordem (SYSTEM_ARCHITECTURE §5, "Ordem segura"): código primeiro (versão que não grava as colunas); EXPORTAR
-- job_prestart_evidence e os valores de prestart_returns/prestart_error; só então este down. Não é operação rotineira.
SET LOCAL lock_timeout = '5s';
DROP TABLE worker_commit_probe;
DROP TABLE job_prestart_evidence;
ALTER TABLE jobs DROP COLUMN prestart_error, DROP COLUMN prestart_returns;
