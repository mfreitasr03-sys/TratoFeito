import { withTransaction } from '../db/pool.js';
import { registerHandler, registerSchedule } from './jobs.js';
import { logger } from './logger.js';
import { RECONCILIATION_INSERT_SQL } from './reconciliation-sql.js';

/** Remove jobs concluídos/mortos antigos para a tabela não crescer sem limite. */
export const RETENTION_DAYS = 14;

/**
 * Guarda de retenção (P12; SYSTEM_ARCHITECTURE §5.3; PR 4) + registro (PR 6): um job `dead` com run
 * **confirmada** pela TX3 (conjunto fechado de estados da §5.3/§5.4 — o mesmo da guarda F-03) NÃO é
 * apagado enquanto não houver registro persistente dele em `job_reconciliations`. O registro é criado
 * nesta mesma execução, antes do `DELETE`, na mesma transação (ordem da §5.3); um job nunca é apagado
 * sem que o seu registro tenha sido confirmado na mesma transação ou antes. Jobs sem run confirmada
 * (inclusive `dead` de `market.ingest` sem confirmação e jobs de outros tipos) seguem a retenção
 * normal de 14 dias. A reconciliação nunca altera jobs, runs, uploads ou anúncios: a única escrita
 * aqui é o registro, e o `DELETE` é o da retenção normal. Além disso, o cleanup apaga as evidências
 * `job_prestart_evidence` resolvidas há mais de 365 dias (SA §5.3; D6-11); `pending` e `acknowledged`
 * nunca são apagadas automaticamente, e os registros `job_reconciliations` não são apagados aqui —
 * a retenção deles segue a de `audit_events` (decisão de negócio pendente, DEPLOYMENT).
 */
/** Retenção das evidências resolvidas (SA §5.3; D6-11): 365 dias depois de `state_changed_at`. */
export const EVIDENCE_RETENTION_DAYS = 365;
export const PRESTART_EVIDENCE_PURGE_SQL = `DELETE FROM job_prestart_evidence
  WHERE state IN ('resolved_dismissed', 'resolved_reexecuted')
    AND state_changed_at < now() - interval '${EVIDENCE_RETENTION_DAYS} days'`;

export const JOBS_CLEANUP_SQL = `DELETE FROM jobs j WHERE j.status IN ('succeeded','dead') AND j.finished_at < now() - ($1 || ' days')::interval
  AND NOT (j.status = 'dead'
    AND EXISTS (SELECT 1 FROM market_ingestion_runs r WHERE r.job_id = j.id
      AND (r.status = 'succeeded'
        OR (r.status = 'partial' AND r.error_code IN ('page_limit', 'rate_limited'))
        OR (r.status = 'failed' AND r.error_code IN ('all_rejected', 'empty_response'))))
    AND NOT EXISTS (SELECT 1 FROM job_reconciliations c WHERE c.job_id = j.id))
  RETURNING j.id`;

export function registerCoreHandlers() {
  registerHandler('jobs.cleanup', async () => {
    const { registered, removed, evidenceRemoved } = await withTransaction(async (db) => {
      const reg = await db.query(RECONCILIATION_INSERT_SQL);
      const del = await db.query(JOBS_CLEANUP_SQL, [String(RETENTION_DAYS)]);
      const ev = await db.query(PRESTART_EVIDENCE_PURGE_SQL);
      return { registered: reg.rowCount ?? 0, removed: del.rows.length, evidenceRemoved: ev.rowCount ?? 0 };
    });
    logger.info({ registered, removed, evidenceRemoved }, 'limpeza de jobs antigos');
  });
}

export async function registerCoreSchedules() {
  await registerSchedule('jobs.cleanup', 'jobs.cleanup', 24 * 3600);
}
