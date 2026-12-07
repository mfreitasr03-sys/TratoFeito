import { query } from '../db/pool.js';
import { registerHandler, registerSchedule } from './jobs.js';
import { logger } from './logger.js';

/** Remove jobs concluídos/mortos antigos para a tabela não crescer sem limite. */
export const RETENTION_DAYS = 14;

/**
 * Guarda de retenção (P12; SYSTEM_ARCHITECTURE §5.3; PR 4): um job com run **confirmada** pela TX3 (conjunto
 * fechado de estados da §5.3/§5.4 — o mesmo da guarda F-03) NÃO é apagado, por mais antigo que seja: ele é a
 * evidência que a reconciliação consome. O registro persistente `job_reconciliations` é do PR 6; até lá, a
 * retenção é esta guarda, sem nenhuma outra escrita. Jobs sem run confirmada (inclusive `dead` de
 * `market.ingest` sem confirmação e jobs de outros tipos) seguem a retenção normal de 14 dias.
 */
export const JOBS_CLEANUP_SQL = `DELETE FROM jobs j WHERE j.status IN ('succeeded','dead') AND j.finished_at < now() - ($1 || ' days')::interval
  AND NOT EXISTS (SELECT 1 FROM market_ingestion_runs r WHERE r.job_id = j.id
    AND (r.status = 'succeeded'
      OR (r.status = 'partial' AND r.error_code IN ('page_limit','rate_limited'))
      OR (r.status = 'failed' AND r.error_code IN ('all_rejected','empty_response'))))
  RETURNING j.id`;

export function registerCoreHandlers() {
  registerHandler('jobs.cleanup', async () => {
    const r = await query(JOBS_CLEANUP_SQL, [String(RETENTION_DAYS)]);
    logger.info({ removed: r.length }, 'limpeza de jobs antigos');
  });
}

export async function registerCoreSchedules() {
  await registerSchedule('jobs.cleanup', 'jobs.cleanup', 24 * 3600);
}
