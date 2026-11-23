import { pool } from './db/pool.js';
import { assertNoReservedPrefix } from './db/reserved-prefix.js';
import { registerCreditHandlers, registerCreditSchedules } from './modules/credits/jobs.js';
import { registerMarketHandlers, registerMarketSchedules } from './modules/market-radar/jobs.js';
import { registerCoreHandlers, registerCoreSchedules } from './shared/job-handlers.js';
import { startWorker } from './shared/jobs.js';
import { logger } from './shared/logger.js';

// Processo separado da API: coleta e jobs recorrentes. Módulos futuros registram seus handlers aqui.
async function main() {
  await assertNoReservedPrefix(pool); // S0.2 TID1: antes do registro das agendas e de qualquer claim
  registerCoreHandlers();
  await registerCoreSchedules();
  registerMarketHandlers();
  await registerMarketSchedules();
  registerCreditHandlers();
  await registerCreditSchedules();
  const w = startWorker();
  logger.info('worker iniciado');
  const stop = async (sig: string) => {
    logger.info({ sig }, 'encerrando worker');
    const t = setTimeout(() => process.exit(1), 20_000); t.unref();
    await w.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGINT', () => void stop('SIGINT'));
}
main().catch((e) => { logger.error({ err: e }, 'falha ao iniciar worker'); process.exit(1); });
