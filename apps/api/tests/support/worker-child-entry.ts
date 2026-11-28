/**
 * Ponto de entrada de teste do worker (S0.2 PR 2c-2, F5; TY3 (m5) e (m12)): o mesmo `startWorkerProcess` do
 * `src/worker.ts`, com uma única diferença permitida pela TS (TY3 (m), "predicado injetado pelo teste"): a varredura usa
 * o predicado `Timeout`/`PgSleep` no lugar de `IPC`/`SyncRep`, porque no CI não há réplica e o `COMMIT` preso fica em
 * `pg_sleep`. Os eventos do protocolo vão em JSON (um por linha) para a saída padrão, com o nível numérico do pino.
 * `createTestSweep` lança fora de `NODE_ENV=test` (S8). Só é executado por `tests/support/worker-process.ts`.
 */
import { startWorkerProcess } from '../../src/worker/entry.js';
import type { EventLevel } from '../../src/worker/protocol/events.js';
import { createTestSweep, PG_SLEEP_WAIT } from './protocol-test-factory.js';

const LEVEL: Record<EventLevel, number> = { debug: 20, info: 30, warn: 40, error: 50 };
void startWorkerProcess({
  events: (event, level, fields) => { process.stdout.write(`${JSON.stringify({ event, level: LEVEL[level], ...fields })}\n`); },
  seams: { sweepFactory: (deps) => createTestSweep(deps, { waitEvent: PG_SLEEP_WAIT }) },
});
