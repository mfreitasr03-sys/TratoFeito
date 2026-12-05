-- Reverte a 017: remove só o índice da correlação run → job. DROP INDEX pega ACCESS EXCLUSIVE em market_ingestion_runs; com o
-- lock_timeout, 55P03 desfaz a reversão inteira (o migrate:down também é transacional) e ela é repetida fora de pico.
-- Nenhum dado é perdido (job_id e job_lease_token são da 014). NUNCA com o worker S0.2 do PR 4 ativo: a guarda F-03 e a
-- retenção continuam corretas sem o índice, mas fazem varredura sequencial.
SET LOCAL lock_timeout = '5s';
DROP INDEX market_runs_job_idx;
