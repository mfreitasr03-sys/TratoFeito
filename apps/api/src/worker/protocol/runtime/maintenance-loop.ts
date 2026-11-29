import { runInProtocolContext } from '../context.js';
import { RateLimiter } from '../rate-limit.js';
import type { Execution, UnitDeps } from '../units/common.js';
import { runOrphanRelease, runProbeCleanup, runSchedulesEnqueue } from '../units/maintenance.js';
import { runRecovery, type RecoveryState } from '../units/recovery.js';
import type { GatePermit } from './loop.js';

/**
 * Laço de manutenção (SYSTEM_ARCHITECTURE §9, "Manutenção (PR 3)"; §3.4, canais): independente do laço de claims e do
 * handler. Um por processo, no canal `maintenance` (o 6º canal; cota de órfãos 6).
 *
 * - **Timer encadeado** (`setTimer` sobre o relógio injetável): o próximo ciclo só é agendado depois de o anterior
 *   terminar, então nunca há dois ciclos sobrepostos no processo. O primeiro ciclo roda no `start()`; o intervalo δ
 *   (MI ± MJ, jitter uniforme em [−MJ, +MJ], que espalha as réplicas) conta do **início** do ciclo anterior: o próximo
 *   atraso é max(0, δ − D), ou seja, s_{k+1} = s_k + max(δ, D_k). Assim a duração dos passos não se soma ao intervalo,
 *   e a garantia G3 fica TTL + G + max(MI + MJ, D_max) + R (R: a recuperação até o COMMIT; ressalva formal).
 * - **Passos isolados**, em série, cada um com seu `try/catch`: a falha de um não impede os seguintes nem o próximo
 *   ciclo. Erro (exceção, ou resultado de erro/desconhecido da unidade) → `worker.maintenance_error` com o passo, no
 *   máximo um por minuto por passo, com a contagem dos suprimidos (RateLimiter).
 * - **Portão:** cada passo só começa com o portão de trabalho novo aberto (SA §3.4, "Portão de trabalho novo").
 * - **Passos** (PR 3, G3), em série: recuperação (`recovery`, fora da suspensão da evidência), liberação de runs órfãs
 *   e limpeza legada (`orphan_release`, corpo da §8), schedules (`schedules_enqueue`, uma instrução) e limpeza da sonda
 *   (`probe_cleanup`). Todos são unidades do protocolo no canal `maintenance`.
 */
export interface MaintenanceDeps extends UnitDeps {
  readonly permit: GatePermit;
  readonly recovery: RecoveryState;
  /** MI em ms. */
  readonly intervalMs?: number;
  /** MJ em ms. */
  readonly jitterMs?: number;
  /** Fonte do jitter, em [0, 1); injetável nos testes. */
  readonly random?: () => number;
  /** Passos do ciclo; padrão: `maintenanceSteps(this)`. Só os testes passam outros. */
  readonly steps?: readonly MaintenanceStep[];
}

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 30_000;
export const DEFAULT_MAINTENANCE_JITTER_MS = 5_000;

export type MaintenanceStepName = 'recovery' | 'orphan_release' | 'schedules_enqueue' | 'probe_cleanup';

/** Falha conhecida de um passo, para o registro (o passo não lança por erro de banco: devolve a falha). */
export interface StepFailure { readonly cause: string; readonly sqlstate?: string }

export interface MaintenanceStep {
  readonly name: MaintenanceStepName;
  run(): Promise<StepFailure | undefined>;
}

const failureOf = (e: Execution<unknown>): StepFailure | undefined =>
  e.kind === 'error' ? { cause: e.cause, sqlstate: e.sqlstate } : e.kind === 'unknown' ? { cause: e.cause } : undefined;

/** Os quatro passos da manutenção do PR 3, na ordem da SA §9 (mais a limpeza da sonda, §3.4). */
export function maintenanceSteps(d: Omit<MaintenanceDeps, 'steps'>): readonly MaintenanceStep[] {
  return [
    { name: 'recovery', run: async () => {
      if (d.recovery.isSuspended(d.clock.time.now())) return undefined;
      const r = await runRecovery(d, d.recovery);
      return r.kind === 'error' ? { cause: r.cause, sqlstate: r.sqlstate } : undefined;
    } },
    { name: 'orphan_release', run: async () => failureOf(await runOrphanRelease(d)) },
    { name: 'schedules_enqueue', run: async () => failureOf(await runSchedulesEnqueue(d)) },
    { name: 'probe_cleanup', run: async () => failureOf(await runProbeCleanup(d)) },
  ];
}

export class MaintenanceLoop {
  private running = false;
  /**
   * `stop()` pedido (no encerramento, pelo passo 1 do `drain`): o ciclo em curso não começa passo novo (G7, P2-1). O passo
   * em execução termina normalmente; `start()` limpa o pedido. Um `runOnce()` direto, sem `start()`, não é afetado.
   */
  private stopRequested = false;
  private timer: ReturnType<MaintenanceDeps['clock']['timers']['setTimer']> | undefined;
  private inflight: Promise<void> | undefined;
  private readonly errors: RateLimiter;
  private cycles = 0;
  private readonly steps: readonly MaintenanceStep[];

  constructor(private readonly d: MaintenanceDeps) {
    this.errors = new RateLimiter(d.clock.time);
    this.steps = d.steps ?? maintenanceSteps(d);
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

  /**
   * Um ciclo: os passos em série, cada um isolado e só com o portão aberto. Depois de `stop()` (encerramento), nenhum passo
   * novo começa; o que já estava em execução termina (G7, P2-1).
   */
  async runOnce(): Promise<void> {
    for (const st of this.steps) {
      if (this.stopRequested) break;
      if (!this.d.permit.gateOpen()) continue;
      await this.step(st.name, async () => {
        const f = await st.run();
        if (f) this.report(st.name, f.cause, f.sqlstate);
      });
    }
    this.cycles++;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    // ciclo de um start anterior ainda em curso (stop() seguido de start()): o fim dele agenda o próximo; agendar aqui
    // criaria uma segunda cadeia, com ciclos simultâneos
    if (this.inflight === undefined) this.schedule(0);
  }

  /** Nenhum ciclo novo e nenhum passo novo no ciclo em curso; espera o passo em execução (e o ciclo) terminar. */
  async stop(): Promise<void> {
    this.running = false;
    this.stopRequested = true;
    if (this.timer !== undefined) { this.d.clock.timers.clearTimer(this.timer); this.timer = undefined; }
    await this.inflight;
  }

  private schedule(delayMs: number): void {
    this.timer = this.d.clock.timers.setTimer(delayMs, () => {
      this.timer = undefined;
      if (!this.running) return;
      const startedAt = this.d.clock.time.now();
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
          // intervalo contado do INÍCIO do ciclo (G3): s_{k+1} = s_k + max(δ, D_k); nunca antes do fim do ciclo atual
          if (this.running) this.schedule(Math.max(0, this.nextDelayMs() - (this.d.clock.time.now() - startedAt)));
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

  private report(step: MaintenanceStepName | 'cycle', cause: string, sqlstate: string | undefined): void {
    const hit = this.errors.hit(step);
    if (hit.emit) this.d.events('worker.maintenance_error', 'error', { step, error: cause.slice(0, 200), sqlstate: sqlstate ?? null, suppressed: hit.suppressed });
  }
}
