-- S0.2 / PR preparatório (016; v3.6.10, V369-03): devoluções antes do início, evidência durável e tabela sentinela da sonda.
-- SOMENTE SCHEMA: nenhum código lê ou grava estes objetos ainda (sonda e controlador da pausa: PR 2b; claim, liberação e
-- recuperação: PR 2c). Sem backfill: jobs existentes começam com prestart_returns = 0.
-- ALTER TABLE ... ADD COLUMN com DEFAULT constante não reescreve a tabela (PostgreSQL 11+), mas o ACCESS EXCLUSIVE fica na fila
-- atrás de FOR KEY SHARE em andamento e bloqueia claims e heartbeats enquanto espera: daí o lock_timeout. 55P03 desfaz a
-- migration inteira, nada é registrado em schema_migrations, e ela é repetida fora de pico.
SET LOCAL lock_timeout = '5s';

ALTER TABLE jobs
  ADD COLUMN prestart_returns integer NOT NULL DEFAULT 0,
  ADD COLUMN prestart_error text;

-- Evidência durável (SYSTEM_ARCHITECTURE §5, "Evidência durável e detecção"; v3.6.10, V369-04). Gravada na MESMA transação que o
-- estado do job (devolução que leva a dead; (R-b) da recuperação). SEM FK para jobs (jobs é limpa pelo jobs.cleanup e a evidência
-- tem de sobreviver) e SEM payload (minimização, LGPD): a correlação é por job_id, claim_token, dedup_key, job_type e claimed_at.
CREATE TABLE job_prestart_evidence (
  id               bigserial PRIMARY KEY,
  job_id           uuid NOT NULL,
  job_type         text NOT NULL,
  dedup_key        text,
  reason           text NOT NULL CHECK (reason IN ('prestart_limit', 'o14_suspect')),
  claim_token      uuid NOT NULL,                 -- o lease_token da reivindicação
  claimed_at       timestamptz,
  attempts         integer NOT NULL,
  max_attempts     integer NOT NULL,
  prestart_returns integer NOT NULL,
  prestart_error   text,
  last_error       text,
  job_status_after text NOT NULL CHECK (job_status_after IN ('queued', 'dead')),
  recorded_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  state            text NOT NULL DEFAULT 'pending'
                   CHECK (state IN ('pending', 'acknowledged', 'resolved_reexecuted', 'resolved_dismissed')),
  state_changed_at timestamptz,
  state_changed_by uuid,                          -- administrador da plataforma (sem FK: a especificação não define uma)
  resolution_note  text,
  UNIQUE (job_id, reason, claim_token)            -- ON CONFLICT ... DO NOTHING torna a inserção idempotente
);
CREATE INDEX job_prestart_evidence_state_recorded_idx ON job_prestart_evidence (state, recorded_at);

-- Tabela sentinela da sonda (v3.6.11, V3610-02): a sonda ESCREVE aqui (gera WAL), uma linha por worker, sem dados pessoais.
-- pause_generation: geração da pausa capturada pela sonda (v3.6.18, F1).
CREATE TABLE worker_commit_probe (
  worker_id        text PRIMARY KEY,
  probed_at        timestamptz NOT NULL,
  pause_generation bigint NOT NULL
);
