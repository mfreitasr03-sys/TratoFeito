import { runInProtocolContext } from '../context.js';
import { RateLimiter } from '../rate-limit.js';
import { runClaim, type ClaimOpenStreak } from '../units/claim.js';
import { runClaimRelease, type DeferredReleaseSlot } from '../units/claim-release.js';
import { pause } from '../units/common.js';
import { runJobCycle, type CycleDeps, type CycleResult } from './job-cycle.js';

/**
 * Laço de posse do worker (SYSTEM_ARCHITECTURE §3.4 e §9). Um por processo, serial no canal da unidade do job.
 *
 * - claim só com `permit.claimAllowed()` (fora da pausa e com o portão aberto);
 * - `COMMIT` do claim com resultado desconhecido: o handler nunca executa; liberação imediata (3 execuções) e, esgotada,
 *   liberação adiada (vaga única) — a pausa já foi acionada pelo envoltório;
 * - desde o PR 3 a manutenção (recuperação e agendas) **não** roda aqui: tem laço próprio (`MaintenanceLoop`, canal
 *   `maintenance`), e um job longo não a atrasa (TMT1).
 */
export interface WorkPermit {
  claimAllowed(): boolean;
}

/** Portão de trabalho novo para os passos da manutenção (SA §3.4). */
export interface GatePermit {
  gateOpen(): boolean;
}

export interface LoopDeps extends CycleDeps {
  readonly workerId: string;
  readonly permit: WorkPermit;
  readonly deferred: DeferredReleaseSlot;
  readonly streak?: ClaimOpenStreak;
  readonly pollMs?: number;
}

export type ClaimStep =
  | { readonly kind: 'not_allowed' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'not_claimed' }
  | { readonly kind: 'released'; readonly release: Awaited<ReturnType<typeof runClaimRelease>>; readonly deferred?: 'scheduled' | 'busy' | 'not_scheduled' }
  | { readonly kind: 'cycle'; readonly cycle: CycleResult };

export const DEFAULT_POLL_MS = 2000;

export class JobLoop {
  private running = false;
  private loop: Promise<void> | undefined;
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
    const poll = this.d.pollMs ?? DEFAULT_POLL_MS;
    while (this.running) {
      let worked = false;
      try {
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
