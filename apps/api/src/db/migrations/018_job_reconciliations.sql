-- S0.2 / PR 6 (018): registro persistente de reconciliação (SYSTEM_ARCHITECTURE §5.3; proposta P12).
-- Retrato de um job `dead` de `market.ingest` com trabalho confirmado pela TX3, gravado pelo `jobs.cleanup`
-- na mesma transação que poderia apagar o job (ou pela ação administrativa de mudança de estado, antes do CAS).
-- SEM FK para jobs: o job é apagado pelo `jobs.cleanup` e o registro tem de sobreviver a ele. Sem backfill:
-- os casos retidos pela guarda do PR 4 são registrados na primeira execução do `jobs.cleanup` depois do PR 6.
-- O down é destrutivo (apaga os registros): exportar antes, ver DEPLOYMENT ("Reverter").
-- A tabela é só leitura para a reconciliação: nada aqui altera jobs, runs, uploads ou anúncios.
SET LOCAL lock_timeout = '5s';

CREATE TABLE job_reconciliations (
  job_id           uuid PRIMARY KEY, -- sem FK: o job é apagado e o registro sobrevive
  job_type         text NOT NULL,
  source_code      text,              -- código da fonte, do payload do job (market.ingest: payload->>'source')
  attempts         integer NOT NULL,
  max_attempts     integer NOT NULL,
  claimed_at       timestamptz,
  finished_at      timestamptz,
  last_error       text,
  categoria        text NOT NULL CHECK (categoria IN ('RC-1', 'RC-2')),
  confirmed_run_ids uuid[] NOT NULL DEFAULT '{}',
  final_run_id     uuid,              -- nulo quando a tentativa final é indeterminada (claimed_at nulo)
  upload_coerente  boolean NOT NULL,
  detected_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  estado           text NOT NULL DEFAULT 'pendente'
                   CHECK (estado IN ('pendente', 'em_analise', 'resolvido')),
  resolucao        text CHECK (resolucao IN ('encerrado', 'reexecutado')),
  resolvido_por    uuid,              -- administrador da plataforma (sem FK: a especificação não define uma)
  resolvido_em     timestamptz,
  nota             text,
  CHECK ((estado = 'resolvido') = (resolucao IS NOT NULL)),
  CHECK ((estado = 'resolvido') = (resolvido_por IS NOT NULL)),
  CHECK ((estado = 'resolvido') = (resolvido_em IS NOT NULL)),
  CHECK ((estado = 'resolvido') = (nota IS NOT NULL))
);
CREATE INDEX job_reconciliations_estado_detected_idx ON job_reconciliations (estado, detected_at);
