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
import { JobLoop, type GatePermit, type LoopDeps, type WorkPermit } from '../../src/worker/protocol/runtime/loop.js';
import { MaintenanceLoop, type MaintenanceDeps, type MaintenanceStep } from '../../src/worker/protocol/runtime/maintenance-loop.js';
import type { HarnessOptions } from './protocol-harness.js';
import { unitsHarness } from './units-harness.js';

export const OPEN_PERMIT_FOR_TESTS: WorkPermit & GatePermit = Object.freeze({ claimAllowed: () => true, gateOpen: () => true });

export interface RuntimeHarnessOptions extends HarnessOptions {
  handlers?: HandlerLookup;
  driver?: HeartbeatDriver;
  /** `claimAllowed` para o laço de claims; `gateOpen` para o laço de manutenção (PR 3). */
  permit?: WorkPermit & GatePermit;
  /** Passos da manutenção (padrão: os quatro do PR 3). */
  maintenanceSteps?: readonly MaintenanceStep[];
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
    permit: o.permit ?? OPEN_PERMIT_FOR_TESTS,
    driver: o.driver ?? new ChainedHeartbeat({ ...u.deps, heartbeat: u.hb }),
    pollMs: o.pollMs,
  };
  const loop = new JobLoop(deps);
  // PR 3 (G2): a manutenção saiu do JobLoop para o laço próprio; mesmo portão, mesmo estado de recuperação
  const maintDeps: MaintenanceDeps = {
    ...u.deps, permit: o.permit ?? OPEN_PERMIT_FOR_TESTS, recovery,
    intervalMs: o.maintenanceEveryMs, jitterMs: 0, steps: o.maintenanceSteps,
  };
  const maint = new MaintenanceLoop(maintDeps);
  /** Um ciclo completo: claim → batimento inicial → handler → revogação. `false` quando não havia job a reivindicar. */
  const runOneCycle = async (): Promise<boolean> => {
    const s = await loop.step();
    return s.kind === 'cycle' || s.kind === 'released';
  };
  /** Recuperação (R-a)/(R-b) desta instância, pela unidade `recovery`. */
  const recoverNow = () => runRecovery(deps, recovery);
  return { ...u, deps, loop, maint, runOneCycle, recoverNow };
}
export type RuntimeHarness = ReturnType<typeof runtimeHarness>;

// ------------------------------------------------------------------------------------------- runtime composto (F3)
import { systemClock } from '../../src/shared/clock.js';
import { appNameOf, generateWorkerId } from '../../src/worker/protocol/app-id.js';
import { InitDiagnostics, runInitQuery } from '../../src/worker/protocol/init-query.js';
import type { DerivedParams } from '../../src/worker/protocol/params.js';
import { buildProtocolConnectionConfig, createProtocolPool } from '../../src/worker/protocol/protocol-pool.js';
import { ProtocolRuntime } from '../../src/worker/protocol/runtime/compose.js';
import type { PgProxy } from './pg-proxy.js';
import { captureEvents, protocolUrl, smallParams, type ProtocolTestRole } from './protocol-env.js';
import { createTestEnvelope } from './protocol-test-factory.js';
import { ROLES } from './s02-provision.js';

export interface ComposedOptions {
  params?: DerivedParams;
  proxy?: PgProxy;
  role?: ProtocolTestRole;
  handlers?: HandlerLookup;
  autotestPassed?: () => boolean;
  pollMs?: number;
  maintenanceEveryMs?: number;
  workerId?: string;
  /** SG em ms (PR 3, G4). */
  shutdownGraceMs?: number;
}

/**
 * Runtime composto (`ProtocolRuntime`) com o pool do protocolo da role de teste, relógio real, controlador, sonda,
 * portão e varredura de produção; só o envoltório é o de teste (lista de teste dos grupos 1 e 2, S8).
 */
export function composedRuntime(o: ComposedOptions = {}) {
  const params = o.params ?? smallParams();
  const cap = captureEvents();
  const workerId = o.workerId ?? generateWorkerId();
  const app = appNameOf(workerId);
  const diag = new InitDiagnostics(systemClock.time, cap.events);
  const config = buildProtocolConnectionConfig(protocolUrl(o.role ?? ROLES.hostile, o.proxy), app, {}, cap.events);
  const pool = createProtocolPool(config, params, {
    onConnect: async (c) => { await runInitQuery(c, app, params.lockTimeoutMs, diag, cap.events); },
    events: cap.events,
  });
  const rt = new ProtocolRuntime({
    pool, config, params, workerId, diag, events: cap.events, clock: systemClock,
    autotestPassed: o.autotestPassed ?? (() => true),
    handlers: o.handlers ?? handlerFor,
    pollMs: o.pollMs ?? 100,
    // PR 3 (G2): `maintenanceEveryMs` dos testes = MI sem jitter
    maintenanceIntervalMs: o.maintenanceEveryMs, maintenanceJitterMs: o.maintenanceEveryMs === undefined ? undefined : 0,
    shutdownGraceMs: o.shutdownGraceMs,
    envelopeFactory: (d) => createTestEnvelope(d),
  });
  const close = async () => { await rt.stop(); await pool.end().catch(() => {}); };
  return { rt, cap, params, workerId, app, pool, config, close };
}
export type Composed = ReturnType<typeof composedRuntime>;
