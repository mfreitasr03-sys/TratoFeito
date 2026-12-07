import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { RECONCILIATION_INSERT_ONE_SQL, RECONCILIATION_QUERY_SQL } from '../../shared/reconciliation-sql.js';
import { readWorkerParams } from '../../shared/worker-params.js';
import { classifyTimeoutRun } from './timeout-classification.js';

/**
 * Observabilidade dos jobs (S0.2, PR 6; SYSTEM_ARCHITECTURE §5.3 e §5, "Detecção e alerta";
 * ROADMAP, linha do PR 6; TEST_STRATEGY TV1, TC2–TC7).
 *
 * O `/admin/jobs/health` é SOMENTE LEITURA sobre jobs, runs e uploads: nenhuma consulta aqui altera
 * nada (TC7 afere isso por comparação antes/depois). As únicas escritas do PR 6 são o registro de
 * reconciliação (no `jobs.cleanup`, antes do `DELETE`, ou na ação abaixo, antes do CAS) e as mudanças
 * de estado por CAS — nunca em jobs, runs ou uploads.
 */

/** Prazo do TC7 (decisão D6-6): upload `ready` sem job ativo da fonte há mais que 15 min é órfão. */
export const ORPHAN_UPLOAD_AFTER_MINUTES = 15;
/** Patamar do alerta de `o14_suspect` (decisão D6-7): 3 evidências do mesmo tipo em aberto disparam o alerta. */
export const O14_SUSPECT_ALERT_THRESHOLD = 3;

const mapRun = (r: any) => ({
  runId: r.run_id, jobLeaseToken: r.job_lease_token, status: r.run_status, errorCode: r.error_code,
  startedAt: r.started_at, finishedAt: r.run_finished_at, tentativaFinal: r.tentativa_final,
  uploadId: r.upload_id, uploadStatus: r.upload_status, uploadCoerente: r.upload_coerente,
});

/** Anomalias que a consulta da §5.3 não expressa na coluna `upload_coerente` (verdadeira por vacuidade). */
const anomaliesOf = (rows: any[]): string[] => {
  const out: string[] = [];
  if (rows.some((r) => r.source_kind === 'partner_feed' && r.feed_upload_id === null)) out.push('upload_apagado');
  if (rows.some((r) => r.upload_coerente === false)) out.push('upload_incoerente');
  return out;
};

export async function getJobsHealth() {
  const [recRows, records, evidence, deadNoFinal, orphans, returnsMetric, timeoutRows, finishedJobs] = await Promise.all([
    query<any>(RECONCILIATION_QUERY_SQL),
    query<any>(`SELECT * FROM job_reconciliations WHERE estado IN ('pendente', 'em_analise') ORDER BY detected_at`),
    query<any>(`SELECT * FROM job_prestart_evidence WHERE state IN ('pending', 'acknowledged') ORDER BY recorded_at`),
    query<any>(`SELECT j.id, j.payload ->> 'source' AS source_code, j.attempts, j.claimed_at, j.finished_at, j.last_error,
         (j.claimed_at IS NULL) AS final_attempt_indeterminate
      FROM jobs j WHERE j.status = 'dead' AND j.type = 'market.ingest'
        AND NOT EXISTS (SELECT 1 FROM market_ingestion_runs r WHERE r.job_id = j.id
          AND j.claimed_at IS NOT NULL AND r.started_at >= j.claimed_at)
      ORDER BY j.finished_at DESC LIMIT 100`),
    query<any>(`SELECT u.id, u.source_id, s.code AS source_code, u.filename, u.created_at
      FROM market_feed_uploads u JOIN market_sources s ON s.id = u.source_id
     WHERE u.status = 'ready' AND u.created_at < now() - ($1 || ' minutes')::interval
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.status IN ('queued', 'running')
         AND j.dedup_key LIKE 'market.ingest:' || s.code || ':%')
     ORDER BY u.created_at LIMIT 100`, [String(ORPHAN_UPLOAD_AFTER_MINUTES)]),
    query<any>(`SELECT count(*) FILTER (WHERE prestart_returns > 0)::int AS jobs_with_returns,
         COALESCE(max(prestart_returns), 0)::int AS max_returns FROM jobs`),
    query<any>(`SELECT r.id, s.code AS source_code, r.feed_upload_id, r.started_at, r.finished_at, r.error_message,
         (SELECT count(*)::int FROM market_ingestion_runs r2
           WHERE r2.feed_upload_id = r.feed_upload_id AND r2.error_code = 'timeout') AS timeout_runs_for_upload
      FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id
     WHERE r.error_code = 'timeout' ORDER BY r.started_at DESC LIMIT 100`),
    query<any>(`SELECT id, type, claimed_at, finished_at FROM jobs
     WHERE status IN ('succeeded', 'dead', 'failed') AND claimed_at IS NOT NULL AND finished_at IS NOT NULL
     ORDER BY finished_at DESC LIMIT 200`),
  ]);

  // Limites da F-02: os parâmetros vigentes do worker; inválidos no processo da API ⇒ defaults + sinal.
  const wp = readWorkerParams(process.env);
  const limits = wp.ok
    ? { statementTimeoutMs: wp.params.statementTimeoutMs, batchTxMaxMs: wp.process.batchTxMaxSeconds * 1000 }
    : { statementTimeoutMs: 30000, batchTxMaxMs: 45000 };
  const slowThresholds = wp.ok ? wp.process.slowSeconds : null;

  const byJob = new Map<string, any[]>();
  for (const r of recRows) {
    const list = byJob.get(r.job_id) ?? [];
    list.push(r);
    byJob.set(r.job_id, list);
  }
  const liveJobIds = new Set(byJob.keys());
  const reconciliations = [...byJob.entries()].map(([jobId, rows]) => {
    const first = rows[0];
    const finalRow = rows.find((r) => r.tentativa_final === true);
    return {
      jobId,
      sourceCode: first.source_code,
      attempts: first.attempts,
      maxAttempts: first.max_attempts,
      claimedAt: first.claimed_at,
      finishedAt: first.finished_at,
      lastError: first.last_error,
      categoria: finalRow ? 'RC-1' : 'RC-2',
      confirmedRunIds: rows.map((r) => r.run_id),
      finalRunId: finalRow?.run_id ?? null,
      uploadCoerente: rows.every((r) => r.upload_coerente !== false),
      anomalies: anomaliesOf(rows),
      registro: first.registro_estado ? {
        estado: first.registro_estado, categoria: first.registro_categoria, detectedAt: first.registro_detected_at,
      } : null,
      runs: rows.map(mapRun),
    };
  });
  const mapRecord = (c: any) => ({
    jobId: c.job_id, jobType: c.job_type, sourceCode: c.source_code, attempts: c.attempts,
    maxAttempts: c.max_attempts, claimedAt: c.claimed_at, finishedAt: c.finished_at, lastError: c.last_error,
    categoria: c.categoria, confirmedRunIds: c.confirmed_run_ids, finalRunId: c.final_run_id,
    uploadCoerente: c.upload_coerente, detectedAt: c.detected_at, estado: c.estado,
    resolucao: c.resolucao, resolvidoPor: c.resolvido_por, resolvidoEm: c.resolvido_em, nota: c.nota,
  });
  // Jobs já apagados pelo cleanup aparecem só pelos registros em aberto (SA §5.3).
  const deletedRecords = records.filter((c: any) => !liveJobIds.has(c.job_id)).map(mapRecord);
  const prestartLimitNew = evidence.filter((e: any) => e.reason === 'prestart_limit' && e.state === 'pending').length;
  const o14ByType = new Map<string, number>();
  for (const e of evidence) if (e.reason === 'o14_suspect') o14ByType.set(e.job_type, (o14ByType.get(e.job_type) ?? 0) + 1);
  const slowJobs = slowThresholds === null ? [] : finishedJobs
    .map((j: any) => ({ ...j, durationSeconds: (new Date(j.finished_at).getTime() - new Date(j.claimed_at).getTime()) / 1000 }))
    .filter((j: any) => typeof slowThresholds[j.type] === 'number' && j.durationSeconds > slowThresholds[j.type])
    .map((j: any) => ({ jobId: j.id, type: j.type, claimedAt: j.claimed_at, finishedAt: j.finished_at, durationSeconds: j.durationSeconds, thresholdSeconds: slowThresholds[j.type] }));

  return {
    reconciliations,
    reconciliationRecords: deletedRecords,
    prestartEvidence: evidence.map((e: any) => ({
      id: e.id, jobId: e.job_id, jobType: e.job_type, dedupKey: e.dedup_key, reason: e.reason,
      claimToken: e.claim_token, claimedAt: e.claimed_at, attempts: e.attempts, maxAttempts: e.max_attempts,
      prestartReturns: e.prestart_returns, prestartError: e.prestart_error, lastError: e.last_error,
      jobStatusAfter: e.job_status_after, recordedAt: e.recorded_at, state: e.state,
      stateChangedAt: e.state_changed_at, stateChangedBy: e.state_changed_by, resolutionNote: e.resolution_note,
    })),
    deadJobsWithoutFinalRun: deadNoFinal.map((j: any) => ({
      jobId: j.id, sourceCode: j.source_code, attempts: j.attempts, claimedAt: j.claimed_at,
      finishedAt: j.finished_at, lastError: j.last_error, finalAttemptIndeterminate: j.final_attempt_indeterminate,
    })),
    orphanUploads: orphans.map((u: any) => ({
      uploadId: u.id, sourceId: u.source_id, sourceCode: u.source_code, filename: u.filename, createdAt: u.created_at,
    })),
    orphanUploadAfterMinutes: ORPHAN_UPLOAD_AFTER_MINUTES,
    prestartReturns: returnsMetric[0],
    alerts: {
      newPrestartLimit: prestartLimitNew,
      o14SuspectOverThreshold: [...o14ByType.entries()]
        .filter(([, n]) => n >= O14_SUSPECT_ALERT_THRESHOLD)
        .map(([jobType, count]) => ({ jobType, count, threshold: O14_SUSPECT_ALERT_THRESHOLD })),
    },
    timeouts: {
      runs: timeoutRows.map((r: any) => classifyTimeoutRun({
        runId: r.id, sourceCode: r.source_code, feedUploadId: r.feed_upload_id,
        startedAt: r.started_at, finishedAt: r.finished_at, errorMessage: r.error_message,
      }, { ...limits, timeoutRunsForUpload: r.feed_upload_id === null ? 0 : Number(r.timeout_runs_for_upload) })),
      repeatedSignalUploads: (() => {
        const counts = new Map<string, number>();
        for (const r of timeoutRows) if (r.feed_upload_id !== null) counts.set(r.feed_upload_id, (counts.get(r.feed_upload_id) ?? 0) + 1);
        return [...counts.entries()].filter(([, n]) => n >= 2).map(([feedUploadId, timeoutRuns]) => ({ feedUploadId, timeoutRuns }));
      })(),
    },
    slowJobs,
    slowThresholds,
    workerParamsValid: wp.ok,
  };
}

export const reconciliationUpdateSchema = z.object({
  estado: z.enum(['em_analise', 'resolvido']),
  resolucao: z.enum(['encerrado', 'reexecutado']).optional(),
  nota: z.string().trim().min(3).max(1000).optional(),
}).refine((v) => (v.estado === 'resolvido' ? Boolean(v.resolucao) && Boolean(v.nota) : !v.resolucao && !v.nota), {
  message: 'resolver exige resolucao e nota; em_analise não aceita resolucao nem nota',
});

/**
 * Mudança de estado do registro de reconciliação (TC4; SA §5.3): `pendente → em_analise → resolvido`
 * (a resolução direta de `pendente` é aceita), sempre por CAS no estado anterior; repetir não tem efeito
 * (409). A ação cria o registro antes (`ON CONFLICT DO NOTHING`, mesma transação) quando o caso ainda
 * não foi registrado pelo `jobs.cleanup`. `resolvido` exige `resolucao` (`encerrado`|`reexecutado`) e
 * nota; registra autor e data e gera `audit_event`. A reexecução em si é pela ação que já existe
 * (`POST /admin/market/sources/:id/run`, job novo — nunca reanima o `dead`).
 */
export async function updateReconciliation(actorId: string, jobId: string, input: z.infer<typeof reconciliationUpdateSchema>) {
  return withTransaction(async (db) => {
    await db.query(RECONCILIATION_INSERT_ONE_SQL, [jobId]);
    const cur = await one<any>(`SELECT * FROM job_reconciliations WHERE job_id = $1`, [jobId], db);
    if (!cur) throw notFound('Nenhum caso de reconciliação para este job.');
    if (cur.estado === 'resolvido') throw conflict('Registro já resolvido: a segunda resolução não tem efeito.');
    const expected = input.estado === 'em_analise' ? ['pendente'] : ['pendente', 'em_analise'];
    if (!expected.includes(cur.estado)) throw conflict(`Transição inválida de ${cur.estado} para ${input.estado}.`);
    const upd = await db.query(
      `UPDATE job_reconciliations SET estado = $2, resolucao = $3, resolvido_por = $4, resolvido_em = $5, nota = $6
        WHERE job_id = $1 AND estado = ANY($7) RETURNING *`,
      [jobId, input.estado, input.estado === 'resolvido' ? input.resolucao! : null,
        input.estado === 'resolvido' ? actorId : null,
        input.estado === 'resolvido' ? new Date() : null,
        input.estado === 'resolvido' ? input.nota! : null, expected]);
    if (upd.rowCount === 0) throw conflict('O registro mudou de estado concorrentemente: reavalie o caso.');
    await audit({
      actorId, action: 'jobs.reconciliation_updated', entityType: 'job_reconciliation', entityId: jobId,
      data: { from: cur.estado, to: input.estado, resolucao: input.resolucao ?? null },
    }, db);
    const r = upd.rows[0];
    return {
      jobId: r.job_id, estado: r.estado, resolucao: r.resolucao, resolvidoPor: r.resolvido_por,
      resolvidoEm: r.resolvido_em, nota: r.nota, categoria: r.categoria, detectedAt: r.detected_at,
    };
  });
}

export const prestartEvidenceUpdateSchema = z.object({
  state: z.enum(['acknowledged', 'resolved_dismissed', 'resolved_reexecuted']),
  note: z.string().trim().min(3).max(1000).optional(),
}).refine((v) => (v.state === 'acknowledged' ? !v.note : Boolean(v.note)), {
  message: 'resolver exige nota; reconhecer não aceita nota',
});

/**
 * Mudança de estado da evidência `job_prestart_evidence` (TC6): por CAS no estado anterior; estados
 * resolvidos são finais (409 na segunda resolução). Registra autor e data e gera `audit_event`. A
 * reexecução em si, quando for o caso, é pela ação que já existe
 * (`POST /admin/market/sources/:id/run`, job novo) — aqui só se registra a decisão do operador.
 */
export async function updatePrestartEvidence(actorId: string, id: string, input: z.infer<typeof prestartEvidenceUpdateSchema>) {
  return withTransaction(async (db) => {
    const cur = await one<any>(`SELECT * FROM job_prestart_evidence WHERE id = $1`, [id], db);
    if (!cur) throw notFound('Evidência não encontrada.');
    const expected = input.state === 'acknowledged' ? ['pending'] : ['pending', 'acknowledged'];
    if (!expected.includes(cur.state)) throw conflict(`Transição inválida de ${cur.state} para ${input.state}.`);
    const upd = await db.query(
      `UPDATE job_prestart_evidence SET state = $2, state_changed_at = clock_timestamp(), state_changed_by = $3, resolution_note = $4
        WHERE id = $1 AND state = ANY($5) RETURNING *`,
      [id, input.state, actorId, input.state === 'acknowledged' ? null : input.note!, expected]);
    if (upd.rowCount === 0) throw conflict('A evidência mudou de estado concorrentemente: reavalie o caso.');
    await audit({
      actorId, action: 'jobs.prestart_evidence_updated', entityType: 'job_prestart_evidence', entityId: id,
      data: { from: cur.state, to: input.state, reason: cur.reason },
    }, db);
    const r = upd.rows[0];
    return {
      id: r.id, jobId: r.job_id, state: r.state, stateChangedAt: r.state_changed_at,
      stateChangedBy: r.state_changed_by, resolutionNote: r.resolution_note,
    };
  });
}
