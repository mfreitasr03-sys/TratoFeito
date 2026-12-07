/**
 * Reconciliação de jobs `dead` com trabalho confirmado (S0.2, PR 6; SYSTEM_ARCHITECTURE §5.3; proposta P12).
 *
 * A reconciliação SÓ LÊ jobs, runs e uploads e NUNCA altera nenhum deles. A única escrita é o registro
 * persistente `job_reconciliations` (migration 018), feito pelo `jobs.cleanup` (ou pela ação administrativa,
 * antes do CAS de estado), na mesma transação que poderia apagar o job. Reexecução é sempre um job novo,
 * pela ação administrativa que já existe (`POST /admin/market/sources/:id/run`).
 *
 * Conjunto fechado de estados confirmados pela TX3 (§5.3, item 1 — o mesmo da guarda F-03): `succeeded`;
 * `partial` com `page_limit`/`rate_limited`; `failed` com `all_rejected`/`empty_response`. Nunca
 * `status <> 'running'` nem outra simplificação. O alias da run nestes fragmentos é sempre `r`.
 */
export const CONFIRMED_RUN_CONDITION = `(r.status = 'succeeded'
    OR (r.status = 'partial' AND r.error_code IN ('page_limit', 'rate_limited'))
    OR (r.status = 'failed' AND r.error_code IN ('all_rejected', 'empty_response')))`;

/**
 * Consulta da §5.3 (planejada para o PR 6; só leitura, sem lock): uma linha por (job `dead` de
 * `market.ingest`, run confirmada pela TX3), com o estado do registro anexado por `LEFT JOIN` e o
 * código/tipo da fonte. `upload_coerente` segue a definição da §5.3 (verdadeiro por vacuidade quando o
 * upload foi apagado — `feed_upload_id` nulo por `ON DELETE SET NULL`); a anomalia de run confirmada de
 * feed de arquivo com `feed_upload_id` nulo é marcada pelo serviço (campo `anomalies`), não por esta coluna.
 */
export const RECONCILIATION_QUERY_SQL = `SELECT j.id AS job_id, j.attempts, j.max_attempts, j.claimed_at, j.finished_at, j.last_error,
       r.id AS run_id, r.job_lease_token, r.status AS run_status, r.error_code, r.started_at, r.finished_at AS run_finished_at,
       CASE WHEN j.claimed_at IS NULL THEN NULL ELSE r.started_at >= j.claimed_at END AS tentativa_final,
       u.id AS upload_id, u.status AS upload_status, u.run_id AS upload_run_id,
       r.feed_upload_id, r.source_id,
       (r.feed_upload_id IS NULL OR (u.run_id = r.id AND u.status IN ('ingested', 'failed'))) AS upload_coerente,
       s.code AS source_code, s.kind AS source_kind,
       c.estado AS registro_estado, c.categoria AS registro_categoria, c.detected_at AS registro_detected_at
  FROM jobs j
  JOIN market_ingestion_runs r ON r.job_id = j.id
  JOIN market_sources s ON s.id = r.source_id
  LEFT JOIN market_feed_uploads u ON u.id = r.feed_upload_id
  LEFT JOIN job_reconciliations c ON c.job_id = j.id
 WHERE j.status = 'dead' AND j.type = 'market.ingest'
   AND ${CONFIRMED_RUN_CONDITION}
 ORDER BY j.id, r.started_at, r.id`;

/**
 * Registro idempotente (TC3; §5.3, "Gatilho, elegibilidade e ordem"): todo job `dead` de `market.ingest`
 * com pelo menos uma run confirmada, sem condição de idade, uma única vez (`ON CONFLICT DO NOTHING`).
 * `categoria`: RC-1 quando alguma run confirmada é da tentativa final (`started_at >= claimed_at`);
 * RC-2 nos demais casos (inclusive `claimed_at` nulo). `upload_coerente`: falso só quando há run
 * confirmada de feed de arquivo com upload presente mas incoerente (`run_id` ou `status`); verdadeiro
 * por vacuidade nos demais casos (fonte não arquivo, upload apagado). O registro é o retrato do caso no
 * momento da detecção; a classificação informativa é do operador (relógio do servidor).
 */
export const RECONCILIATION_INSERT_SQL = `INSERT INTO job_reconciliations
  (job_id, job_type, source_code, attempts, max_attempts, claimed_at, finished_at, last_error,
   categoria, confirmed_run_ids, final_run_id, upload_coerente)
SELECT j.id, j.type, j.payload ->> 'source', j.attempts, j.max_attempts, j.claimed_at, j.finished_at, j.last_error,
  CASE WHEN EXISTS (
    SELECT 1 FROM market_ingestion_runs r
     WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION} AND j.claimed_at IS NOT NULL AND r.started_at >= j.claimed_at
  ) THEN 'RC-1' ELSE 'RC-2' END,
  (SELECT array_agg(r.id ORDER BY r.started_at, r.id) FROM market_ingestion_runs r
    WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION}),
  (SELECT r.id FROM market_ingestion_runs r
    WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION} AND j.claimed_at IS NOT NULL AND r.started_at >= j.claimed_at
    ORDER BY r.started_at, r.id LIMIT 1),
  NOT EXISTS (
    SELECT 1 FROM market_ingestion_runs r
      JOIN market_sources s ON s.id = r.source_id
      LEFT JOIN market_feed_uploads u ON u.id = r.feed_upload_id
     WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION} AND s.kind = 'partner_feed'
       AND r.feed_upload_id IS NOT NULL AND NOT (u.run_id = r.id AND u.status IN ('ingested', 'failed'))
  )
FROM jobs j
WHERE j.status = 'dead' AND j.type = 'market.ingest'
  AND EXISTS (SELECT 1 FROM market_ingestion_runs r WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION})
ON CONFLICT (job_id) DO NOTHING`;

/**
 * Variante por job do registro acima (`$1` = job_id): a ação administrativa de mudança de estado faz
 * o mesmo `INSERT … ON CONFLICT DO NOTHING` do job em questão antes do CAS de estado, na mesma
 * transação — assim um caso detectado pela consulta pode ser resolvido antes da próxima execução
 * diária do `jobs.cleanup` (§5.3, "Gatilho, elegibilidade e ordem").
 */
export const RECONCILIATION_INSERT_ONE_SQL = `INSERT INTO job_reconciliations
  (job_id, job_type, source_code, attempts, max_attempts, claimed_at, finished_at, last_error,
   categoria, confirmed_run_ids, final_run_id, upload_coerente)
SELECT j.id, j.type, j.payload ->> 'source', j.attempts, j.max_attempts, j.claimed_at, j.finished_at, j.last_error,
  CASE WHEN EXISTS (
    SELECT 1 FROM market_ingestion_runs r
     WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION} AND j.claimed_at IS NOT NULL AND r.started_at >= j.claimed_at
  ) THEN 'RC-1' ELSE 'RC-2' END,
  (SELECT array_agg(r.id ORDER BY r.started_at, r.id) FROM market_ingestion_runs r
    WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION}),
  (SELECT r.id FROM market_ingestion_runs r
    WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION} AND j.claimed_at IS NOT NULL AND r.started_at >= j.claimed_at
    ORDER BY r.started_at, r.id LIMIT 1),
  NOT EXISTS (
    SELECT 1 FROM market_ingestion_runs r
      JOIN market_sources s ON s.id = r.source_id
      LEFT JOIN market_feed_uploads u ON u.id = r.feed_upload_id
     WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION} AND s.kind = 'partner_feed'
       AND r.feed_upload_id IS NOT NULL AND NOT (u.run_id = r.id AND u.status IN ('ingested', 'failed'))
  )
FROM jobs j
WHERE j.id = $1 AND j.status = 'dead' AND j.type = 'market.ingest'
  AND EXISTS (SELECT 1 FROM market_ingestion_runs r WHERE r.job_id = j.id AND ${CONFIRMED_RUN_CONDITION})
ON CONFLICT (job_id) DO NOTHING`;
