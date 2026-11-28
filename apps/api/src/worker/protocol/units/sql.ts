/**
 * SQL das unidades de posse do PR 2 (SYSTEM_ARCHITECTURE §5 e §5.2), transcrito dos blocos da especificação, só com os
 * nomes de parâmetro (`$worker`, `$ttl`, `$max`, `$motivo`, `$base`, `$grace`, `$skip`, `$ids`, …) trocados pela
 * posição. Os desvios de texto são só de tipagem de parâmetro, onde o PostgreSQL não infere o tipo:
 * - `$2::uuid` no `SELECT` da evidência da devolução (um parâmetro sem tipo na lista de saída de um `INSERT … SELECT`
 *   resolveria como `text`, e `claim_token` é `uuid`).
 * - `$N::int` / `$N::double precision` nos parâmetros numéricos da recuperação, onde o mesmo parâmetro aparece em
 *   contextos diferentes.
 *
 * Inspeção do SQL (critério 7 do RM do PR 2, coberta por teste em `s02-params.test.ts`): nenhuma decisão de lease usa
 * `now()`; o claim grava `locked_at` e `claimed_at` com o mesmo carimbo; o claim devolve `payload::text`.
 * O `now()` em `run_at <= now()` do claim é o da especificação ("SKIP LOCKED não espera, então now() em run_at só
 * afeta a latência"): não é decisão de lease.
 *
 * Nenhum literal de transação aqui (S3): as unidades rodam pelo envoltório, que é o único que abre, confirma ou desfaz.
 */

/** Claim (§5). $1 = worker, $2 = TTL em segundos. */
export const CLAIM_SQL = `UPDATE jobs j SET status='running', attempts=j.attempts+1, locked_by=$1,
       locked_at=c.ts, claimed_at=c.ts,
       lease_token=gen_random_uuid(), lease_expires_at=c.ts+make_interval(secs=>$2)
  FROM (SELECT clock_timestamp() AS ts) c
 WHERE j.id=(SELECT id FROM jobs WHERE status='queued' AND run_at<=now() ORDER BY run_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
   AND j.status='queued'
RETURNING j.id, j.type, j.payload::text AS payload_text, j.attempts, j.max_attempts, j.lease_token, j.lease_expires_at`;

/** Liberação do claim (§5): só pelo id, espera (até LT) a transação antiga do claim. $1 = id. */
export const CLAIM_RELEASE_SELECT_SQL = 'SELECT status, lease_token FROM jobs WHERE id=$1 FOR UPDATE';

/**
 * Devolução antes do início (§5): o mesmo `UPDATE` serve à liberação do claim e à liberação graceful antes do
 * batimento inicial confirmado. $1 = id, $2 = token, $3 = $max (5), $4 = $motivo, $5 = $base (30).
 */
export const PRESTART_RETURN_SQL = `UPDATE jobs SET status=CASE WHEN prestart_returns+1 > $3 THEN 'dead' ELSE 'queued' END,
       attempts=GREATEST(attempts-1,0),
       prestart_returns=prestart_returns+1, prestart_error=$4,
       finished_at=CASE WHEN prestart_returns+1 > $3 THEN clock_timestamp() END,
       last_error=CASE WHEN prestart_returns+1 > $3 THEN 'limite de devoluções antes do início atingido' ELSE last_error END,
       run_at=CASE WHEN prestart_returns=0 THEN clock_timestamp() ELSE clock_timestamp()+make_interval(secs=>LEAST($5*power(2,prestart_returns-1),21600)) END,
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running'
RETURNING id, status, prestart_returns`;

/** Evidência durável do limite (§5), na mesma transação da devolução que levou a `dead`. $1 = id, $2 = token. */
export const PRESTART_EVIDENCE_SQL = `INSERT INTO job_prestart_evidence (job_id, job_type, dedup_key, reason, claim_token, claimed_at, attempts, max_attempts,
       prestart_returns, prestart_error, last_error, job_status_after)
SELECT id, type, dedup_key, 'prestart_limit', $2::uuid, claimed_at, attempts, max_attempts, prestart_returns, prestart_error, last_error, status
  FROM jobs WHERE id=$1 AND status='dead' AND lease_token IS NULL
ON CONFLICT (job_id, reason, claim_token) DO NOTHING`;

/** Batimento inicial (§5): marca `claimed_at + 1 µs`. $1 = id, $2 = token, $3 = TTL. */
export const HEARTBEAT_INITIAL_SQL = `UPDATE jobs SET locked_at=GREATEST(locked_at, claimed_at+interval '1 microsecond'), lease_expires_at=clock_timestamp()+make_interval(secs=>$3)
 WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING lease_expires_at`;

/** Batimento regular (§5): `locked_at >= claimed_at + 2 µs`. $1 = id, $2 = token, $3 = TTL. */
export const HEARTBEAT_REGULAR_SQL = `UPDATE jobs SET locked_at=GREATEST(clock_timestamp(), claimed_at+interval '2 microseconds'), lease_expires_at=clock_timestamp()+make_interval(secs=>$3)
 WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING lease_expires_at`;

/** Revogações (§5): o `SELECT` filtra pelo token ANTES de esperar o lock. $1 = id, $2 = token. */
export const REVOKE_SELECT_SQL = "SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE";

/** Conclusão (§5). $1 = id, $2 = token. */
export const REVOKE_COMPLETE_SQL = `UPDATE jobs SET status='succeeded', finished_at=clock_timestamp(), last_error=NULL,
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running'`;

/** Falha (§5). $1 = id, $2 = token, $3 = last_error, $4 = $base. */
export const REVOKE_FAIL_SQL = `UPDATE jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,
       finished_at=CASE WHEN attempts>=max_attempts THEN clock_timestamp() END,
       run_at=CASE WHEN attempts<max_attempts THEN clock_timestamp()+make_interval(secs=>LEAST($4*power(2,attempts-1),21600)) ELSE run_at END,
       last_error=$3, lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running'`;

/** Liberação graceful depois do batimento inicial confirmado (§5). $1 = id, $2 = token. */
export const REVOKE_GRACEFUL_SQL = `UPDATE jobs SET status='queued', attempts=GREATEST(attempts-1,0), run_at=clock_timestamp(), last_error='liberado no encerramento',
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running'`;

/**
 * Releitura sem lock do resultado desconhecido (NV9, §3.4): revogações e devolução graceful. Não vale para a
 * liberação do claim (V366-01). Roda como transação própria pelo envoltório (toda transação `tfp1:` é unidade).
 * $1 = id.
 */
export const REREAD_SQL = 'SELECT status, lease_token FROM jobs WHERE id=$1';

/** (R-a) da recuperação (§5.2). $1 = grace (s), $2 = $skip (uuid[]). */
export const RECOVERY_RA_SQL = `SELECT id, type, dedup_key, lease_token, claimed_at, attempts, max_attempts, prestart_returns, prestart_error, last_error,
       (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) AS ns,
       (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL
        AND locked_at = claimed_at + interval '1 microsecond') AS o14_suspect
  FROM jobs
 WHERE status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$1)
   AND NOT (id = ANY(COALESCE($2::uuid[], '{}'::uuid[])))
 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`;

/** (R-a) isolado de uma linha (§5.1, "Refazer por linha"): a mesma instrução, com `AND id=$id` e `LIMIT 1`. $3 = id. */
export const RECOVERY_RA_ONE_SQL = `SELECT id, type, dedup_key, lease_token, claimed_at, attempts, max_attempts, prestart_returns, prestart_error, last_error,
       (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) AS ns,
       (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL
        AND locked_at = claimed_at + interval '1 microsecond') AS o14_suspect
  FROM jobs
 WHERE status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$1)
   AND NOT (id = ANY(COALESCE($2::uuid[], '{}'::uuid[])))
   AND id=$3
 ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`;

/** (R-b) da recuperação (§5.2). $1 = ids (uuid[]), $2 = grace (s), $3 = $max (5), $4 = $base (30). */
export const RECOVERY_RB_SQL = `UPDATE jobs SET status=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                            THEN CASE WHEN prestart_returns+1 > $3::int THEN 'dead' ELSE 'queued' END
                            WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,
       attempts=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) THEN GREATEST(attempts-1,0) ELSE attempts END,
       prestart_returns=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) THEN prestart_returns+1 ELSE prestart_returns END,
       prestart_error=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                           THEN 'claim sem início confirmado (lease vencido)' ELSE prestart_error END,
       finished_at=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                        THEN CASE WHEN prestart_returns+1 > $3::int THEN clock_timestamp() END
                        WHEN attempts>=max_attempts THEN clock_timestamp() END,
       run_at=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                   THEN CASE WHEN prestart_returns=0 THEN clock_timestamp() ELSE clock_timestamp()+make_interval(secs=>LEAST($4::double precision*power(2,prestart_returns-1),21600)) END
                   WHEN attempts<max_attempts THEN clock_timestamp()+make_interval(secs=>LEAST($4::double precision*power(2,attempts-1),21600)) ELSE run_at END,
       last_error=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                       THEN CASE WHEN prestart_returns+1 > $3::int THEN 'limite de devoluções antes do início atingido' ELSE last_error END
                       ELSE 'lease expirado (worker perdido)' END,
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=ANY($1::uuid[]) AND status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$2)
RETURNING id, status, prestart_returns`;

/** Evidência da recuperação (§5.2), só para as linhas que o (R-b) alterou. $1 = ids, $2 = reasons, $3 = tokens. */
export const RECOVERY_EVIDENCE_SQL = `INSERT INTO job_prestart_evidence (job_id, job_type, dedup_key, reason, claim_token, claimed_at, attempts, max_attempts,
       prestart_returns, prestart_error, last_error, job_status_after)
SELECT jb.id, jb.type, jb.dedup_key, e.r, e.tok, jb.claimed_at, jb.attempts, jb.max_attempts, jb.prestart_returns, jb.prestart_error, jb.last_error, jb.status
  FROM unnest($1::uuid[], $2::text[], $3::uuid[]) AS e(j, r, tok)
  JOIN jobs jb ON jb.id = e.j AND jb.lease_token IS NULL
ON CONFLICT (job_id, reason, claim_token) DO NOTHING`;

// ------------------------------------------------------------------------------------------- PR 3: manutenção
/**
 * `schedules_enqueue` (SA §9): uma instrução — agendas vencidas `FOR UPDATE SKIP LOCKED` → `UPDATE last_enqueued_at`
 * → `INSERT INTO jobs … ON CONFLICT DO NOTHING` sobre o `jobs_dedup_active_uq` (mesma `dedup_key` `schedule:<nome>` e
 * mesmo `max_attempts` 5 do `enqueueDueSchedules`). Tudo ou nada: uma queda antes do `COMMIT` não perde a janela; com
 * várias réplicas, cada agenda vencida é enfileirada por uma só (as outras pulam a linha travada e, depois do `COMMIT`,
 * já não a veem vencida).
 */
export const SCHEDULES_ENQUEUE_SQL = `WITH due AS (
  SELECT name FROM job_schedules
   WHERE enabled AND (last_enqueued_at IS NULL OR last_enqueued_at <= clock_timestamp() - make_interval(secs=>interval_seconds))
   FOR UPDATE SKIP LOCKED
), upd AS (
  UPDATE job_schedules s SET last_enqueued_at=clock_timestamp() FROM due WHERE s.name=due.name
  RETURNING s.name, s.type, s.payload
)
INSERT INTO jobs (type, payload, run_at, dedup_key, max_attempts)
SELECT type, payload, clock_timestamp(), 'schedule:' || name, 5 FROM upd
ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL AND status IN ('queued','running') DO NOTHING
RETURNING id`;

/** `probe_cleanup` (SA §3.4, pausa): apaga as linhas da tabela sentinela com `probed_at` de mais de 7 dias. */
export const PROBE_CLEANUP_SQL = "DELETE FROM worker_commit_probe WHERE probed_at < clock_timestamp() - interval '7 days'";
