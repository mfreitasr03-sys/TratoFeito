/**
 * Montagem do runtime do protocolo para as suítes (S0.2 PR 2c-2, F1): o harness das unidades (pool `tfp1:` com a role
 * de teste, envoltório de teste, conexão dedicada do heartbeat) mais o laço de posse (`JobLoop`) com os handlers
 * registrados em `shared/jobs.ts`. Só é importado por arquivos de `apps/api/tests/`.
 *
 * `OPEN_PERMIT_FOR_TESTS`: portão aberto e pausa liberada, sem o controlador e o portão reais. A ligação ao controlador
 * da pausa, à sonda e ao portão é da etapa F3 (TPA1, TPA2, TPA4); estas suítes testam o ciclo de posse, não o portão.
 */
import { handlerFor } from '../../src/shared/jobs.js';
import { DeferredReleaseSlot } from '../../src/worker/protocol/units/claim-release.js';
import { GracefulSlot } from '../../src/worker/protocol/units/prestart-graceful.js';
import { RecoveryState, runRecovery } from '../../src/worker/protocol/units/recovery.js';
import type { HandlerLookup, HeartbeatDriver } from '../../src/worker/protocol/runtime/job-cycle.js';
import { ChainedHeartbeat } from '../../src/worker/protocol/runtime/heartbeat-timer.js';
import { JobLoop, type LoopDeps, type WorkPermit } from '../../src/worker/protocol/runtime/loop.js';
import type { HarnessOptions } from './protocol-harness.js';
import { unitsHarness } from './units-harness.js';

export const OPEN_PERMIT_FOR_TESTS: WorkPermit = Object.freeze({ claimAllowed: () => true, gateOpen: () => true });

export interface RuntimeHarnessOptions extends HarnessOptions {
  handlers?: HandlerLookup;
  driver?: HeartbeatDriver;
  permit?: WorkPermit;
  maintenance?: () => Promise<unknown>;
  pollMs?: number;
  maintenanceEveryMs?: number;
}

export function runtimeHarness(o: RuntimeHarnessOptions = {}) {
  const u = unitsHarness(o);
  const recovery = new RecoveryState();
  const deps: LoopDeps = {
    ...u.deps,
    workerId: u.workerId,
    heartbeat: u.hb,
    handlers: o.handlers ?? handlerFor,
    graceful: new GracefulSlot(u.deps),
    deferred: new DeferredReleaseSlot(u.deps),
    recovery,
    permit: o.permit ?? OPEN_PERMIT_FOR_TESTS,
    driver: o.driver ?? new ChainedHeartbeat({ ...u.deps, heartbeat: u.hb }),
    maintenance: o.maintenance,
    pollMs: o.pollMs,
    maintenanceEveryMs: o.maintenanceEveryMs,
  };
  const loop = new JobLoop(deps);
  /** Um ciclo completo: claim → batimento inicial → handler → revogação. `false` quando não havia job a reivindicar. */
  const runOneCycle = async (): Promise<boolean> => {
    const s = await loop.step();
    return s.kind === 'cycle' || s.kind === 'released';
  };
  /** Recuperação (R-a)/(R-b) desta instância, pela unidade `recovery`. */
  const recoverNow = () => runRecovery(deps, recovery);
  return { ...u, deps, loop, runOneCycle, recoverNow };
}
export type RuntimeHarness = ReturnType<typeof runtimeHarness>;
