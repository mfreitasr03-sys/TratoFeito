/**
 * Módulo de suporte a testes que injeta a lista de teste de SQLSTATE (SYSTEM_ARCHITECTURE §3.4, "Lista de teste").
 * A S8 exige que só arquivos de `apps/api/tests/` o importem. Lança se `NODE_ENV` não for `test`.
 *
 * Códigos fictícios da classe `ZT`, que o PostgreSQL não usa (apêndice "PostgreSQL Error Codes" do PostgreSQL 16:
 * classes 00–58, F0, HV, P0 e XX). Não é evidência de homologação e não altera as listas de produção.
 */
import type { ConnectionSource, EnvelopeDeps } from '../../src/worker/protocol/envelope.js';
import { InternalOrphanSweep, InternalPauseController, InternalUnitEnvelope, type InternalPauseOptions, type InternalSweepOptions } from '../../src/worker/protocol/envelope-internal.js';
import type { PauseControllerDeps } from '../../src/worker/protocol/pause-controller.js';
import type { SweepDeps } from '../../src/worker/protocol/sweep.js';
import type { SqlStateLists } from '../../src/worker/protocol/open-classify.js';

export const TEST_GROUP1_CODE = 'ZT001';
export const TEST_GROUP2_CODE = 'ZT002';

function assertTestEnv(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('a lista de teste de SQLSTATE só existe com NODE_ENV=test');
}

export function testSqlStateLists(): SqlStateLists {
  assertTestEnv();
  return { group1: [TEST_GROUP1_CODE], group2: [TEST_GROUP2_CODE] };
}

export function createTestEnvelope(deps: EnvelopeDeps, opts: { onRfqListenerInstall?: () => void; connectionSource?: ConnectionSource } = {}): InternalUnitEnvelope {
  return new InternalUnitEnvelope(deps, { lists: testSqlStateLists(), onRfqListenerInstall: opts.onRfqListenerInstall, connectionSource: opts.connectionSource });
}

/** Predicado do CI sem réplica: o `COMMIT` preso por `pg_sleep` fica em `Timeout`/`PgSleep` (TY3 (m)). */
export const PG_SLEEP_WAIT = Object.freeze({ type: 'Timeout', event: 'PgSleep' });

export function createTestSweep(deps: SweepDeps, opts: InternalSweepOptions = {}): InternalOrphanSweep {
  assertTestEnv();
  return new InternalOrphanSweep(deps, opts);
}

export function createTestPauseController(deps: PauseControllerDeps, opts: InternalPauseOptions = {}): InternalPauseController {
  assertTestEnv();
  return new InternalPauseController(deps, opts);
}
