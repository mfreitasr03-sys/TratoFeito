-- Down da 018 (S0.2, PR 6): remove a tabela de registros de reconciliação.
-- DESTRUTIVO: apaga os registros (o retrato dos casos). Antes dele: reverter o código que grava/lê a tabela
-- (jobs.cleanup, /admin/jobs/health e as ações administrativas) e EXPORTAR job_reconciliations (todas as linhas),
-- ver DEPLOYMENT ("Reverter"). Não há reimportação.
SET LOCAL lock_timeout = '5s';

DROP TABLE job_reconciliations;
