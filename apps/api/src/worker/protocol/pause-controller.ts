import type { Clock, TimerHandle } from '../../shared/clock.js';
import type { OrphanRegistry } from './channels.js';
import type { PauseEntryReason } from './envelope.js';
import type { ProtocolEvents } from './events.js';
import type { WorkGate } from './gate.js';
import type { DerivedParams } from './params.js';
import { RateLimiter } from './rate-limit.js';
import { sealFields } from './seal.js';

/**
 * Controlador da pausa de reivindicação (SYSTEM_ARCHITECTURE §3.4, "Pausa de reivindicação" e "Geração da pausa").
 *
 * - Começa em pausa, com `G_p = 1`.
 * - Toda entrada, de qualquer motivo e inclusive com a pausa já ativa, incrementa `G_p` no mesmo bloco síncrono que
 *   registra o motivo. `worker.claim_pause` sai sempre na entrada com a pausa inativa; com a pausa ativa
 *   (`renewed = true`), no máximo um por minuto por motivo, com os suprimidos.
 * - Uma sonda por vez. A sonda captura `g = G_p` no mesmo bloco síncrono do pedido de conexão.
 * - Saída: num único bloco síncrono, sem `await` entre a leitura e a mudança de estado (S6), se `g === G_p`, a
 *   última varredura terminou com sucesso sem órfão depois da janela de boot e o conjunto de órfãos está vazio.
 *   Nenhuma comparação de instantes decide a saída.
 * - Intervalo global entre sondas: HB, dobrando até TTL, independente do motivo; só volta a HB depois de TTL
 *   contínuo fora da pausa.
 *
 * Nada aqui é ligado ao `worker.ts` no PR 2b: o claim, que consultaria `claimAllowed()`, é do PR 2c.
 */
export type PauseReason = PauseEntryReason | 'boot' | 'gate_closed' | 'unit_open_repeated';

export interface PauseControllerDeps {
  readonly clock: Clock;
  readonly gate: WorkGate;
  readonly orphans: OrphanRegistry;
  readonly events: ProtocolEvents;
  readonly params: DerivedParams;
  /** Verificação de `synchronous_commit` no início de cada pausa (só registro; L15). */
  readonly onPauseStart?: () => void;
}

export const PAUSE_ONGOING_EVERY_MS = 5 * 60_000;

export class PauseController {
  /** Pontos de injeção só de teste (TPG4, TPG5); inertes. Só a subclasse do módulo interno os define. */
  protected onProbeClassified: () => void = () => {};
  protected onProbeConnectRequested: () => void = () => {};

  private paused = true;
  private generation = 1;
  private pauseStartedAt: number;
  private lastValidExitAt: number | undefined;
  private interval: number;
  private probeInFlight = false;
  private probeTimer: TimerHandle | undefined;
  private ongoingTimer: TimerHandle | undefined;
  private runProbe: (() => Promise<void>) | undefined;
  private readonly renewLimiter: RateLimiter;
  private readonly staleLimiter: RateLimiter;
  private readonly hb: number;
  private readonly ttl: number;

  constructor(private readonly deps: PauseControllerDeps) {
    this.renewLimiter = new RateLimiter(deps.clock.time);
    this.staleLimiter = new RateLimiter(deps.clock.time);
    this.hb = deps.params.heartbeatSeconds * 1000;
    this.ttl = deps.params.leaseSeconds * 1000;
    this.interval = this.hb;
    this.pauseStartedAt = deps.clock.time.now();
    if (new.target === PauseController) this.sealTestPoints();
  }

  /** Lacra os pontos de injeção (PR2B-09). */
  protected sealTestPoints(): void { sealFields(this, ['onProbeClassified', 'onProbeConnectRequested']); }

  get isPaused(): boolean { return this.paused; }
  get currentGeneration(): number { return this.generation; }
  get probeIntervalMs(): number { return this.interval; }
  get probeRunning(): boolean { return this.probeInFlight; }

  /** Claim permitido só fora da pausa e com o portão aberto (consulta do PR 2c). */
  claimAllowed(): boolean { return !this.paused && this.deps.gate.isOpen(); }

  /** Liga a sonda e registra a pausa inicial do boot. */
  start(runProbe: () => Promise<void>): void {
    this.runProbe = runProbe;
    this.deps.events('worker.claim_pause', 'warn', { reason: 'boot', generation: this.generation, renewed: false });
    this.onPauseBegan();
  }

  stop(): void {
    if (this.probeTimer) this.deps.clock.timers.clearTimer(this.probeTimer);
    if (this.ongoingTimer) this.deps.clock.timers.clearTimer(this.ongoingTimer);
    this.probeTimer = this.ongoingTimer = undefined;
    this.runProbe = undefined;
  }

  /** Entrada na pausa. Síncrona: o incremento de `G_p` acontece sempre; o evento pode ser suprimido. */
  enter(reason: PauseReason): void {
    const renewed = this.paused;
    this.generation++;
    this.paused = true;
    if (!renewed) {
      const now = this.deps.clock.time.now();
      if (this.lastValidExitAt !== undefined && now - this.lastValidExitAt >= this.ttl) this.interval = this.hb;
      this.pauseStartedAt = now;
      this.deps.events('worker.claim_pause', 'warn', { reason, generation: this.generation, renewed: false });
      this.onPauseBegan();
      return;
    }
    const h = this.renewLimiter.hit(reason);
    if (h.emit) this.deps.events('worker.claim_pause', 'warn', { reason, generation: this.generation, renewed: true, suppressed: h.suppressed });
  }

  /**
   * Captura da geração pela sonda. Chamada pelo envoltório no mesmo bloco síncrono que `pool.connect()`
   * (`UnitSpec.beforeAcquire`); o ponto de injeção vem logo depois da captura e antes do pedido de conexão.
   */
  // @s6-capture-begin
  captureGeneration(): number {
    const g = this.generation;
    this.onProbeConnectRequested();
    return g;
  }
  // @s6-capture-end

  /**
   * Classificação (a) da sonda que capturou `g`. Chamada no mesmo bloco síncrono que recebe o desfecho.
   * O ponto de injeção roda antes da avaliação; a avaliação é síncrona (S6).
   */
  probeConfirmed(g: number): void {
    this.onProbeClassified();
    this.evaluateExit(g);
  }

  // @s6-exit-begin
  private evaluateExit(g: number): void {
    const current = this.generation;
    if (this.paused && g === current && this.deps.gate.sweepClear() && this.deps.orphans.isEmpty) {
      this.paused = false;
      this.lastValidExitAt = this.deps.clock.time.now();
      if (this.ongoingTimer) this.deps.clock.timers.clearTimer(this.ongoingTimer);
      this.ongoingTimer = undefined;
      this.deps.events('worker.claim_resume', 'info', { generation: g });
      return;
    }
    const h = this.staleLimiter.hit('stale');
    if (h.emit) this.deps.events('worker.claim_resume_stale', 'info', { generation: g, current, suppressed: h.suppressed });
  }
  // @s6-exit-end

  private onPauseBegan(): void {
    this.deps.onPauseStart?.();
    this.scheduleOngoing();
    this.scheduleProbe();
  }

  private scheduleOngoing(): void {
    if (this.ongoingTimer) this.deps.clock.timers.clearTimer(this.ongoingTimer);
    this.ongoingTimer = this.deps.clock.timers.setTimer(PAUSE_ONGOING_EVERY_MS, () => {
      this.ongoingTimer = undefined;
      if (!this.paused) return;
      this.deps.events('worker.claim_pause_ongoing', 'warn', { generation: this.generation, paused_ms: this.deps.clock.time.now() - this.pauseStartedAt });
      this.scheduleOngoing();
    });
  }

  private scheduleProbe(): void {
    if (!this.runProbe || this.probeTimer || this.probeInFlight) return;
    this.probeTimer = this.deps.clock.timers.setTimer(this.interval, () => {
      this.probeTimer = undefined;
      this.tick();
    });
  }

  private tick(): void {
    if (!this.paused || !this.runProbe || this.probeInFlight) return;
    if (!this.deps.gate.isOpen()) { this.scheduleProbe(); return; } // só com o portão aberto
    this.probeInFlight = true;
    this.interval = Math.min(this.interval * 2, this.ttl);
    void this.runProbe().catch(() => {}).finally(() => {
      this.probeInFlight = false;
      if (this.paused) this.scheduleProbe();
    });
  }
}
