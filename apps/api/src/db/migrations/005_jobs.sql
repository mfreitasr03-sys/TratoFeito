-- Fila de jobs no próprio PostgreSQL (sem nova tecnologia). Consumida por um processo `worker` separado.
CREATE TABLE jobs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','dead')),
  run_at        timestamptz NOT NULL DEFAULT now(),
  attempts      int NOT NULL DEFAULT 0,
  max_attempts  int NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  locked_at     timestamptz,
  locked_by     text,
  dedup_key     text,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
-- Só um job ativo por dedup_key: enfileirar duas vezes a mesma coisa não duplica o trabalho.
CREATE UNIQUE INDEX jobs_dedup_active_uq ON jobs (dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('queued','running');
CREATE INDEX jobs_ready_idx ON jobs (run_at) WHERE status = 'queued';
CREATE INDEX jobs_finished_idx ON jobs (finished_at) WHERE status IN ('succeeded','dead');

CREATE TABLE job_schedules (
  name              text PRIMARY KEY,
  type              text NOT NULL,
  payload           jsonb NOT NULL DEFAULT '{}',
  interval_seconds  int NOT NULL CHECK (interval_seconds >= 10),
  enabled           boolean NOT NULL DEFAULT true,
  last_enqueued_at  timestamptz
);
