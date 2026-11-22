-- Reverte a 015: remove só o índice de locking. DROP INDEX pega ACCESS EXCLUSIVE em `jobs`; com o lock_timeout, 55P03 desfaz a
-- reversão inteira (o migrate:down também é transacional) e ela é repetida fora de pico.
-- Ordem (SYSTEM_ARCHITECTURE §5, "Ordem segura"): só depois do down da 016 e NUNCA com o worker S0.2 ativo.
SET LOCAL lock_timeout = '5s';
DROP INDEX jobs_ownership_key_uq;
