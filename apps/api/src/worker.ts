import { pool } from './db/pool.js';
import { assertNoReservedPrefix } from './db/reserved-prefix.js';
import { registerCreditHandlers, registerCreditSchedules } from './modules/credits/jobs.js';
import { registerMarketHandlers, registerMarketSchedules } from './modules/market-radar/jobs.js';
import { registerCoreHandlers, registerCoreSchedules } from './shared/job-handlers.js';
import { logger } from './shared/logger.js';

// Processo separado da API: coleta e jobs recorrentes. Módulos futuros registram seus handlers aqui.
//
// S0.2 PR 2c-2 (estado intermediário da branch, etapa F1): a fila anterior, sem lease, foi retirada e o laço de posse
// do protocolo (`src/worker/protocol/runtime/`) ainda não é iniciado aqui. O boot da SYSTEM_ARCHITECTURE §9
// (parâmetros, `synchronous_commit`, identidade, varredura, pausa e sonda) é ligado na etapa F4. Até lá o worker sai com
// código 1 depois do registro, sem reivindicar nenhum job. Nada disto vai para a `main` antes da conclusão do PR 2c-2.
async function main() {
  await assertNoReservedPrefix(pool); // S0.2 TID1: antes do registro das agendas e de qualquer claim
  registerCoreHandlers();
  await registerCoreSchedules();
  registerMarketHandlers();
  await registerMarketSchedules();
  registerCreditHandlers();
  await registerCreditSchedules();
  logger.error('worker: o laço de posse do protocolo S0.2 ainda não está ligado nesta etapa do PR 2c-2 (boot na etapa F4); nenhum job é reivindicado');
  await pool.end();
  process.exit(1);
}
main().catch((e) => { logger.error({ err: e }, 'falha ao iniciar worker'); process.exit(1); });
