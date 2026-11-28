import { runInProtocolContext } from '../context.js';
import { RateLimiter } from '../rate-limit.js';
import { runClaim, type ClaimOpenStreak } from '../units/claim.js';
import { runClaimRelease, type DeferredReleaseSlot } from '../units/claim-release.js';
import { pause } from '../units/common.js';
import { runRecovery, type RecoveryState } from '../units/recovery.js';
import { runJobCycle, type CycleDeps, type CycleResult } from './job-cycle.js';

/**
 * Laço de posse do worker (SYSTEM_ARCHITECTURE §3.4 e §9; PR 2c-2, F1). Um por processo, serial no canal da unidade do
 * job: a recuperação roda no mesmo laço, entre os ciclos (no PR 2, canal `job_unit`; laço próprio só no PR 3).
 *
 * - claim só com `permit.claimAllowed()` (fora da pausa e com o portão aberto); recuperação só com `permit.gateOpen()`;
 *   a ligação ao controlador da pausa e ao portão reais é da etapa F3;
 * - `COMMIT` do claim com resultado desconhecido: o handler nunca executa; liberação imediata (3 execuções) e, esgotada,
 *   liberação adiada (vaga única) — a pausa já foi acionada pelo envoltório;
 * - a cada `maintenanceEveryMs` (30 s, como a fila anterior): recuperação e, depois, `maintenance` (as agendas,
 *   `enqueueDueSchedules`, em autocommit pelo `db/pool.ts` até o PR 3), chamada fora do contexto do protocolo.
 */
export interface WorkPermit {
  claimAllowed(): boolean;
  gateOpen(): boolean;
}

export interface LoopDeps extends CycleDeps {
  readonly workerId: string;
  readonly permit: WorkPermit;
  readonly recovery: RecoveryState;
  readonly deferred: DeferredReleaseSlot;
  readonly streak?: ClaimOpenStreak;
  /** Passo fora do protocolo depois da recuperação (as agendas). */
  readonly maintenance?: () => Promise<unknown>;
  readonly pollMs?: number;
  readonly maintenanceEveryMs?: number;
}

export type ClaimStep =
  | { readonly kind: 'not_allowed' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'not_claimed' }
  | { readonly kind: 'released'; readonly release: Awaited<ReturnType<typeof runClaimRelease>>; readonly deferred?: 'scheduled' | 'busy' | 'not_scheduled' }
  | { readonly kind: 'cycle'; readonly cycle: CycleResult };

export const DEFAULT_POLL_MS = 2000;
export const DEFAULT_MAINTENANCE_EVERY_MS = 30_000;

export class JobLoop {
  private running = false;
  private loop: Promise<void> | undefined;
  private lastMaintenance: number | undefined;
  private readonly errors: RateLimiter;

  constructor(private readonly d: LoopDeps) {
    this.errors = new RateLimiter(d.clock.time);
  }

  /** Um passo de claim: no máximo um job. Devolve o desfecho (os testes e o laço usam `didWork`). */
  async step(): Promise<ClaimStep> {
    if (!this.d.permit.claimAllowed()) return { kind: 'not_allowed' };
    const r = await runClaim({ ...this.d, workerId: this.d.workerId, streak: this.d.streak });
    if (r.kind === 'empty') return { kind: 'empty' };
    if (r.kind === 'not_claimed') return { kind: 'not_claimed' };
    if (r.kind === 'release_needed') {
      const target = { jobId: r.jobId, token: r.token };
      // no encerramento: uma execução, sem liberação adiada (SA §9, SIGTERM passo 1; a recuperação devolve depois)
      if (this.d.stopping?.()) return { kind: 'released', release: await runClaimRelease(this.d, target, { executions: 1 }) };
      const release = await runClaimRelease(this.d, target);
      if (release.kind !== 'gave_up') return { kind: 'released', release };
      return { kind: 'released', release, deferred: this.d.deferred.schedule(target, r.t0) };
    }
    return { kind: 'cycle', cycle: await runJobCycle(this.d, r.job, r.h) };
  }

  /** Recuperação (com o portão aberto) e o passo fora do protocolo. */
  async maintain(): Promise<void> {
    this.lastMaintenance = this.d.clock.time.now();
    if (this.d.permit.gateOpen() && !this.d.recovery.isSuspended(this.d.clock.time.now())) await runRecovery(this.d, this.d.recovery);
    if (this.d.maintenance) await runInProtocolContext({ kind: 'handler_outside' }, this.d.maintenance);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = runInProtocolContext({ kind: 'machinery', activity: 'job_loop' }, () => this.run());
  }

  /** Para de reivindicar e espera o passo em curso terminar (o encerramento completo é da etapa F4). */
  async stop(): Promise<void> {
    this.running = false;
    await this.loop;
    this.loop = undefined;
  }

  private async run(): Promise<void> {
    const every = this.d.maintenanceEveryMs ?? DEFAULT_MAINTENANCE_EVERY_MS;
    const poll = this.d.pollMs ?? DEFAULT_POLL_MS;
    while (this.running) {
      let worked = false;
      try {
        const now = this.d.clock.time.now();
        if (this.lastMaintenance === undefined || now - this.lastMaintenance >= every) await this.maintain();
        // encerramento pedido durante a manutenção: nenhum claim novo (SA §9, SIGTERM passo 1)
        if (!this.running) break;
        const s = await this.step();
        worked = s.kind === 'cycle' || s.kind === 'released';
      } catch (e) {
        const hit = this.errors.hit('loop');
        if (hit.emit) this.d.events('worker.loop_error', 'error', { error: (e as Error)?.message?.slice(0, 200) ?? 'erro', suppressed: hit.suppressed });
      }
      if (!worked && this.running) await pause(this.d.clock, poll);
    }
  }
}
