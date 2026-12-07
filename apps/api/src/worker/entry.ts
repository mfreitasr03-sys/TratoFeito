import os from 'node:os';
import { pool } from '../db/pool.js';
import { assertNoReservedPrefix } from '../db/reserved-prefix.js';
import { registerCreditHandlers, registerCreditSchedules } from '../modules/credits/jobs.js';
import { registerMarketHandlers, registerMarketSchedules } from '../modules/market-radar/jobs.js';
import { systemClock } from '../shared/clock.js';
import { registerCoreHandlers, registerCoreSchedules } from '../shared/job-handlers.js';
import { handlerFor } from '../shared/jobs.js';
import { logger } from '../shared/logger.js';
import { startHealthServer, type HealthServer } from './health.js';
import { readWorkerParams } from './params-env.js';
import type { EventLevel, ProtocolEvents } from './protocol/events.js';
import { bootWorker, type BootSeams } from './protocol/runtime/boot.js';

/**
 * Ponto de entrada do processo do worker (S0.2 PR 2c-2, F4), fora do protocolo: lê o ambiente, registra o
 * `pool.on('error')` do `db/pool.ts` (SA §3.4, V365-15 e V366-09; o do pool do protocolo é do `createProtocolPool`),
 * confere o prefixo reservado no servidor (TID1, primeira operação de banco), valida as regras vigentes (PR 6: as do PR 4, mais R-SLOW; PR 4: as do PR 3, mais R-BT e C2; PR 3: as do PR 2
 * mais R-MI, R-MJ, R-SG e R-HP; TP3), abre o health HTTP quando
 * `WORKER_HEALTH_PORT` está definido (G6) e chama o boot do protocolo (`bootWorker`). SIGTERM e SIGINT levam ao encerramento em ordem fixa (SA §9; PR 3); qualquer falha antes do laço sai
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
  let health: HealthServer | undefined;
  const exit = (code: number) => { health?.close(); process.exit(code); };
  const failBoot = async (reason: string, err?: unknown) => {
    // escrita síncrona: o processo sai logo em seguida
    process.stderr.write(`worker: boot interrompido (${reason}); saída com código 1\n`);
    if (err) events('worker.boot_aborted', 'error', { reason, error: (err as Error)?.name ?? 'erro' });
    await pool.end().catch(() => undefined);
    exit(1);
  };
  pool.on('error', (err: Error & { code?: string }) => { events('worker.app_pool_error', 'warn', { sqlstate: err.code ?? null }); });
  // P3-1 (PR 3, G4): sinais registrados antes do boot e com `on` (não `once`). Durante o boot, o sinal fica pendente e o
  // encerramento começa assim que o boot termina (se o boot falhar, a saída já é 1); um sinal repetido não interrompe a
  // drenagem (o encerramento é idempotente) e só é registrado.
  let w: Awaited<ReturnType<typeof bootWorker>> | undefined;
  let pending: string | undefined;
  const onSignal = (signal: string) => {
    if (w) {
      if (w.stopping) events('worker.signal_repeated', 'warn', { signal });
      void w.shutdown(0, signal);
      return;
    }
    if (pending) { events('worker.signal_repeated', 'warn', { signal }); return; }
    pending = signal;
    events('worker.signal_during_boot', 'warn', { signal });
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
  try {
    await assertNoReservedPrefix(pool); // TID1: antes de qualquer outra operação de banco e de qualquer agenda
  } catch (e) {
    return failBoot('prefixo reservado', e);
  }
  const p = readWorkerParams(process.env);
  if (!p.ok) {
    events('worker.config_violation', 'error', { violations: p.violations.map((v) => `${v.rule}: ${v.detail}`) });
    process.stderr.write(`worker: violação das regras do PR 6: ${p.violations.map((v) => v.rule).join(', ')}\n`);
    return failBoot('parâmetros');
  }
  // Health (PR 3, G6): só com `WORKER_HEALTH_PORT`; aberto antes do boot do protocolo (e, portanto, de qualquer claim).
  // Porta indisponível → `worker.health_error` e saída 1 (G6-C(i)). Até o boot terminar, `/ready` responde `starting`.
  if (p.process.healthPort !== null) {
    try {
      health = await startHealthServer(p.process.healthPort, () => (w ? w.readiness() : { ready: false, reason: 'starting' }), events);
    } catch (e) {
      events('worker.health_error', 'error', { phase: 'listen', port: p.process.healthPort, code: (e as NodeJS.ErrnoException)?.code ?? null });
      return failBoot('health');
    }
  }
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
      maintenanceSchedule: { intervalMs: p.process.maintenanceIntervalSeconds * 1000, jitterMs: p.process.maintenanceJitterSeconds * 1000 },
      shutdownGraceSeconds: p.process.shutdownGraceSeconds,
      batchTxMaxSeconds: p.process.batchTxMaxSeconds,
      exit,
      seams: o.seams,
    });
  } catch (e) {
    return failBoot('boot do protocolo', e);
  }
  if (pending) void w.shutdown(0, pending);
}
