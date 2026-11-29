import { releaseOrphanRunsSkipLocked, type OrphanRunsResult } from '../../bodies/run-orphans.js';
import type { UnitKind } from '../unit-kinds.js';
import type { UnitTx } from '../envelope.js';
import { execution, type Execution, type UnitDeps } from './common.js';
import { PROBE_CLEANUP_SQL, SCHEDULES_ENQUEUE_SQL } from './sql.js';
import { unitLimits } from './timeouts.js';

/**
 * Unidades da manutenção do PR 3 (SA §3.4, inventário; §8; §9), uma execução por ciclo do laço de manutenção, no canal
 * `maintenance`, com os timeouts da tabela da §3.4 (`unitLimits`). Nenhuma tem orçamento de novas execuções: um
 * resultado desconhecido ou de erro fica para o ciclo seguinte (o trabalho de cada uma é idempotente).
 */
async function runUnit<T>(d: UnitDeps, kind: UnitKind, body: (tx: UnitTx) => Promise<T>): Promise<Execution<T>> {
  const lim = unitLimits(kind, d.params);
  return execution(await d.envelope.run<T>({
    kind,
    channel: lim.channel,
    timeouts: lim.timeouts,
    syncCommit: d.params.syncCommit,
    queryTimeoutMs: lim.queryTimeoutMs,
    acquireTimeoutMs: lim.acquireTimeoutMs,
    body,
  }));
}

/** `orphan_release`: o corpo da §8 (módulo de corpos), variante da manutenção (`SKIP LOCKED`, todas as fontes). */
export function runOrphanRelease(d: UnitDeps): Promise<Execution<OrphanRunsResult>> {
  return runUnit(d, 'orphan_release', (tx) => releaseOrphanRunsSkipLocked(tx, d.params.recoveryGraceSeconds));
}

/** `schedules_enqueue`: uma instrução (SA §9). Devolve quantos jobs foram inseridos. */
export function runSchedulesEnqueue(d: UnitDeps): Promise<Execution<number>> {
  return runUnit(d, 'schedules_enqueue', async (tx) => (await tx.query(SCHEDULES_ENQUEUE_SQL)).rowCount ?? 0);
}

/** `probe_cleanup`: linhas de `worker_commit_probe` com mais de 7 dias. Devolve quantas foram apagadas. */
export function runProbeCleanup(d: UnitDeps): Promise<Execution<number>> {
  return runUnit(d, 'probe_cleanup', async (tx) => (await tx.query(PROBE_CLEANUP_SQL)).rowCount ?? 0);
}
