import os from 'node:os';
import { pool } from '../db/pool.js';
import { assertNoReservedPrefix } from '../db/reserved-prefix.js';
import { registerCreditHandlers, registerCreditSchedules } from '../modules/credits/jobs.js';
import { registerMarketHandlers, registerMarketSchedules } from '../modules/market-radar/jobs.js';
import { systemClock } from '../shared/clock.js';
import { registerCoreHandlers, registerCoreSchedules } from '../shared/job-handlers.js';
import { enqueueDueSchedules, handlerFor } from '../shared/jobs.js';
import { logger } from '../shared/logger.js';
import { readWorkerParams } from './params-env.js';
import type { EventLevel, ProtocolEvents } from './protocol/events.js';
import { bootWorker, type BootSeams } from './protocol/runtime/boot.js';

/**
 * Ponto de entrada do processo do worker (S0.2 PR 2c-2, F4), fora do protocolo: lê o ambiente, registra o
 * `pool.on('error')` do `db/pool.ts` (SA §3.4, V365-15 e V366-09; o do pool do protocolo é do `createProtocolPool`),
 * confere o prefixo reservado no servidor (TID1, primeira operação de banco), valida as regras vigentes (PR 3: as do PR 2
 * mais R-MI, R-MJ, R-SG e R-HP; TP3) e chama o
 * boot do protocolo (`bootWorker`). SIGTERM e SIGINT levam ao encerramento do PR 2c; qualquer falha antes do laço sai
 * com código 1, sem escrita.
 *
 * `seams` e `events` existem só para o processo filho de teste; `src/worker.ts` não passa nenhum dos dois.
 */
export interface WorkerProcessOptions {
  readonly events?: ProtocolEvents;
  readonly seams?: BootSeams;
}

/** Eventos do protocolo no logger da aplicação (JSON, um por linha), com o nome do evento em `event`. */
export function loggerEvents(): ProtocolEvents {
  return (event: string, level: EventLevel, fields) => { logger[level]({ event, ...fields }, event); };
}

async function registerJobs(): Promise<void> {
  registerCoreHandlers();
  await registerCoreSchedules();
  registerMarketHandlers();
  await registerMarketSchedules();
  registerCreditHandlers();
  await registerCreditSchedules();
}

export async function startWorkerProcess(o: WorkerProcessOptions = {}): Promise<void> {
  const events = o.events ?? loggerEvents();
  const exit = (code: number) => process.exit(code);
  const failBoot = async (reason: string, err?: unknown) => {
    // escrita síncrona: o processo sai logo em seguida
    process.stderr.write(`worker: boot interrompido (${reason}); saída com código 1\n`);
    if (err) events('worker.boot_aborted', 'error', { reason, error: (err as Error)?.name ?? 'erro' });
    await pool.end().catch(() => undefined);
    exit(1);
  };
  pool.on('error', (err: Error & { code?: string }) => { events('worker.app_pool_error', 'warn', { sqlstate: err.code ?? null }); });
  try {
    await assertNoReservedPrefix(pool); // TID1: antes de qualquer outra operação de banco e de qualquer agenda
  } catch (e) {
    return failBoot('prefixo reservado', e);
  }
  const p = readWorkerParams(process.env);
  if (!p.ok) {
    events('worker.config_violation', 'error', { violations: p.violations.map((v) => `${v.rule}: ${v.detail}`) });
    process.stderr.write(`worker: violação das regras do PR 3: ${p.violations.map((v) => v.rule).join(', ')}\n`);
    return failBoot('parâmetros');
  }
  let w: Awaited<ReturnType<typeof bootWorker>>;
  try {
    w = await bootWorker({
      params: p.params,
      databaseUrl: process.env.DATABASE_URL!,
      connectionEnv: { PGOPTIONS: process.env.PGOPTIONS },
      appPool: pool,
      events,
      clock: systemClock,
      host: { hostname: os.hostname(), pid: process.pid },
      handlers: handlerFor,
      registerJobs,
      maintenance: enqueueDueSchedules,
      maintenanceSchedule: { intervalMs: p.process.maintenanceIntervalSeconds * 1000, jitterMs: p.process.maintenanceJitterSeconds * 1000 },
      exit,
      seams: o.seams,
    });
  } catch (e) {
    return failBoot('boot do protocolo', e);
  }
  const stop = (signal: string) => { void w.shutdown(0, signal); };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}
