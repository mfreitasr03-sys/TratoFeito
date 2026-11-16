import { query } from '../db/pool.js';
import { registerHandler, registerSchedule } from './jobs.js';
import { logger } from './logger.js';

/** Remove jobs concluídos/mortos antigos para a tabela não crescer sem limite. */
export const RETENTION_DAYS = 14;

export function registerCoreHandlers() {
  registerHandler('jobs.cleanup', async () => {
    const r = await query(`DELETE FROM jobs WHERE status IN ('succeeded','dead') AND finished_at < now() - ($1 || ' days')::interval RETURNING id`, [String(RETENTION_DAYS)]);
    logger.info({ removed: r.length }, 'limpeza de jobs antigos');
  });
}

export async function registerCoreSchedules() {
  await registerSchedule('jobs.cleanup', 'jobs.cleanup', 24 * 3600);
}
