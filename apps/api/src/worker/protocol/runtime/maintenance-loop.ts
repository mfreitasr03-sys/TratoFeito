import { runInProtocolContext } from '../context.js';
import { RateLimiter } from '../rate-limit.js';
import type { UnitDeps } from '../units/common.js';
import { runRecovery, type RecoveryState } from '../units/recovery.js';
import type { GatePermit } from './loop.js';

/**
 * Laço de manutenção (SYSTEM_ARCHITECTURE §9, "Manutenção (PR 3)"; §3.4, canais): independente do laço de claims e do
 * handler. Um por processo, no canal `maintenance` (o 6º canal; cota de órfãos 6).
 *
 * - **Timer encadeado** (`setTimer` sobre o relógio injetável): o próximo ciclo só é agendado depois de o anterior
 *   terminar, então nunca há dois ciclos sobrepostos no processo. O primeiro ciclo roda no `start()`; os seguintes,
 *   MI ± MJ depois do fim do anterior (jitter uniforme em [−MJ, +MJ], que espalha as réplicas).
 * - **Passos isolados**, em série, cada um com seu `try/catch`: a falha de um não impede os seguintes nem o próximo
 *   ciclo. Erro (exceção, ou resultado de erro de banco da unidade) → `worker.maintenance_error` com o passo, no máximo
 *   um por minuto por passo, com a contagem dos suprimidos (RateLimiter).
 * - **Portão:** a recuperação só começa com o portão de trabalho novo aberto (e fora da suspensão da evidência).
 * - Passos do G2: (1) recuperação, unidade `recovery` no canal `maintenance`; (2) as agendas, ainda fora do protocolo
 *   (`enqueueDueSchedules` em autocommit pelo `db/pool.ts`, contexto `handler_outside`) até a unidade
 *   `schedules_enqueue` (G3), que também passa a respeitar o portão. Liberação de órfãs e limpeza da sonda: G3.
 */
export interface MaintenanceDeps extends UnitDeps {
  readonly permit: GatePermit;
  readonly recovery: RecoveryState;
  /** Passo fora do protocolo (as agendas). */
  readonly schedules?: () => Promise<unknown>;
  /** MI em ms. */
  readonly intervalMs?: number;
  /** MJ em ms. */
  readonly jitterMs?: number;
  /** Fonte do jitter, em [0, 1); injetável nos testes. */
  readonly random?: () => number;
}

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 30_000;
export const DEFAULT_MAINTENANCE_JITTER_MS = 5_000;

export type MaintenanceStepName = 'recovery' | 'schedules';

export class MaintenanceLoop {
  private running = false;
  private timer: ReturnType<MaintenanceDeps['clock']['timers']['setTimer']> | undefined;
  private inflight: Promise<void> | undefined;
  private readonly errors: RateLimiter;
  private cycles = 0;

  constructor(private readonly d: MaintenanceDeps) {
    this.errors = new RateLimiter(d.clock.time);
  }

  /** Ciclos completos desde a criação (observabilidade dos testes). */
  get completedCycles(): number { return this.cycles; }

  /** Atraso até o próximo ciclo: MI + U(−MJ, +MJ), nunca negativo. */
  nextDelayMs(): number {
    const mi = this.d.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
    const mj = this.d.jitterMs ?? DEFAULT_MAINTENANCE_JITTER_MS;
    const u = (this.d.random ?? Math.random)();
    return Math.max(0, Math.round(mi + (2 * u - 1) * mj));
  }

  /** Um ciclo: os passos em série, cada um isolado. */
  async runOnce(): Promise<void> {
    await this.step('recovery', async () => {
      if (!this.d.permit.gateOpen() || this.d.recovery.isSuspended(this.d.clock.time.now())) return;
      const r = await runRecovery(this.d, this.d.recovery);
      if (r.kind === 'error') this.report('recovery', r.cause, r.sqlstate);
    });
    if (this.d.schedules) {
      const schedules = this.d.schedules;
      await this.step('schedules', () => runInProtocolContext({ kind: 'handler_outside' }, schedules));
    }
    this.cycles++;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // ciclo de um start anterior ainda em curso (stop() seguido de start()): o fim dele agenda o próximo; agendar aqui
    // criaria uma segunda cadeia, com ciclos simultâneos
    if (this.inflight === undefined) this.schedule(0);
  }

  /** Nenhum ciclo novo; espera o ciclo em curso terminar. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) { this.d.clock.timers.clearTimer(this.timer); this.timer = undefined; }
    await this.inflight;
  }

  private schedule(delayMs: number): void {
    this.timer = this.d.clock.timers.setTimer(delayMs, () => {
      this.timer = undefined;
      if (!this.running) return;
      this.inflight = runInProtocolContext({ kind: 'machinery', activity: 'maintenance_loop' }, () => this.runOnce())
        // o ciclo nunca rejeita: uma falha fora dos passos (por exemplo, do próprio logger em `report`) não pode virar
        // rejeição não tratada nem fazer `stop()` rejeitar
        .catch((e: unknown) => {
          try {
            this.d.events('worker.maintenance_error', 'error', { step: 'cycle', error: ((e as Error)?.message ?? 'erro').slice(0, 200), sqlstate: null, suppressed: 0 });
          } catch { /* logger indisponível: nada mais a fazer */ }
        })
        .finally(() => {
          this.inflight = undefined;
          if (this.running) this.schedule(this.nextDelayMs());
        });
    });
  }

  private async step(name: MaintenanceStepName, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.report(name, (e as Error)?.message ?? 'erro', (e as { code?: string })?.code);
    }
  }

  private report(step: MaintenanceStepName, cause: string, sqlstate: string | undefined): void {
    const hit = this.errors.hit(step);
    if (hit.emit) this.d.events('worker.maintenance_error', 'error', { step, error: cause.slice(0, 200), sqlstate: sqlstate ?? null, suppressed: hit.suppressed });
  }
}
