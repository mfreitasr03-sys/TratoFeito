import type { TimerHandle } from '../../../shared/clock.js';
import type { HeartbeatConnection } from '../dedicated-client.js';
import type { UnitDeps } from '../units/common.js';
import { runHeartbeat, type BeatResult, type BeatTarget } from '../units/heartbeat.js';
import type { HeartbeatDriver, HeartbeatSession } from './job-cycle.js';

/**
 * Heartbeat regular do caminho normal (SYSTEM_ARCHITECTURE §5 e §9; PR 2c-2, F2):
 *
 * - **Encadeado:** o próximo batimento começa em max(início do anterior + HB, fim do anterior); um `setTimeout` por vez,
 *   agendado no fim do batimento anterior. Nunca há dois batimentos em voo na conexão dedicada (TY3 (d)).
 * - **Desfechos:** 1 linha → renovado (h passa a ser o envio do `UPDATE` desse batimento); 0 linhas → posse perdida:
 *   `onLost()` (o ciclo aborta `ctx.signal`) e nenhum batimento a mais; falha (erro, resultado desconhecido, canal
 *   bloqueado pela regra do canal) → falha de batimento, o encadeamento continua (TT1). A contenção de um `COMMIT`
 *   desconhecido é do envoltório (estouro de QT_HB com o socket aberto, ou `'error'`/socket fechado sem o passo 3).
 * - **Auto-fence por tempo (SF):** SF conta desde h da última renovação confirmada; um batimento atrasado, pulado ou
 *   falho só antecipa o auto-fence. Em h + SF o timer destrói a conexão dedicada **mesmo com batimento em voo**
 *   (`envelope.abortLocal('heartbeat')`: com `COMMIT` pendente, contenção sem o passo 3, TY3 (m2)), para os batimentos
 *   e chama `onLost()` (TT2). Na parada, se h + SF já passou sem o timer ter disparado (atraso do laço de eventos), o
 *   resultado também é posse perdida: o auto-fence nunca é adiado além de SF.
 * - **Parada:** `stop()` para o encadeamento, espera o batimento em voo (o timer de SF continua valendo durante a espera)
 *   e devolve se a posse foi perdida. Depois da parada nenhuma conexão nova é aberta pela sessão.
 */
export class ChainedHeartbeat implements HeartbeatDriver {
  constructor(private readonly d: UnitDeps & { readonly heartbeat: HeartbeatConnection }) {}

  start(target: BeatTarget & { readonly h: number }, onLost: () => void): HeartbeatSession {
    return new BeatSession(this.d, target, onLost);
  }
}

class BeatSession implements HeartbeatSession {
  private stopped = false;
  private lost = false;
  private fenced = false;
  private lastH: number;
  private beatTimer: TimerHandle | undefined;
  private sfTimer: TimerHandle | undefined;
  private inflight: Promise<void> | undefined;
  private readonly hbMs: number;
  private readonly sfMs: number;
  private readonly ev: { job_id: string };

  constructor(private readonly d: UnitDeps & { readonly heartbeat: HeartbeatConnection }, private readonly t: BeatTarget & { readonly h: number }, private readonly onLost: () => void) {
    this.hbMs = d.params.heartbeatSeconds * 1000;
    this.sfMs = d.params.selfFenceSeconds * 1000;
    this.lastH = t.h;
    this.ev = { job_id: t.jobId };
    this.armSelfFence();
    this.scheduleNext(t.h);
  }

  async stop(): Promise<{ readonly lost: boolean }> {
    this.halt();
    while (this.inflight) await this.inflight;
    if (this.sfTimer) { this.d.clock.timers.clearTimer(this.sfTimer); this.sfTimer = undefined; }
    if (!this.lost && !this.fenced && this.d.clock.time.now() >= this.lastH + this.sfMs) this.selfFence('at_stop');
    return { lost: this.lost || this.fenced };
  }

  private halt(): void {
    this.stopped = true;
    if (this.beatTimer) { this.d.clock.timers.clearTimer(this.beatTimer); this.beatTimer = undefined; }
  }

  private armSelfFence(): void {
    if (this.sfTimer) this.d.clock.timers.clearTimer(this.sfTimer);
    this.sfTimer = this.d.clock.timers.setTimer(Math.max(0, this.lastH + this.sfMs - this.d.clock.time.now()), () => {
      this.sfTimer = undefined;
      this.selfFence('timer');
    });
  }

  private scheduleNext(prevStart: number): void {
    if (this.stopped) return;
    const delay = Math.max(0, prevStart + this.hbMs - this.d.clock.time.now());
    this.beatTimer = this.d.clock.timers.setTimer(delay, () => {
      this.beatTimer = undefined;
      this.beat();
    });
  }

  private beat(): void {
    if (this.stopped || this.inflight) return;
    const started = this.d.clock.time.now();
    const p = runHeartbeat(this.d, this.d.heartbeat, this.t, 'regular')
      .then((r) => this.onResult(r), (e: unknown) => {
        this.d.events('job.heartbeat_failed', 'warn', { ...this.ev, cause: (e as Error)?.name ?? 'erro', unknown: true });
      })
      .finally(() => {
        if (this.inflight === p) this.inflight = undefined;
        this.scheduleNext(started); // fim do anterior; no mínimo início + HB
      });
    this.inflight = p;
  }

  private onResult(r: BeatResult): void {
    if (r.kind === 'renewed') {
      if (this.fenced || this.lost) return;
      this.lastH = r.h;
      this.armSelfFence();
      return;
    }
    if (r.kind === 'lost') {
      if (this.lost || this.fenced) return;
      this.lost = true;
      this.halt();
      if (this.sfTimer) { this.d.clock.timers.clearTimer(this.sfTimer); this.sfTimer = undefined; }
      this.d.events('job.heartbeat_lost', 'warn', this.ev);
      this.notifyLost();
      return;
    }
    this.d.events('job.heartbeat_failed', 'warn', { ...this.ev, cause: r.cause, unknown: r.unknown, sqlstate: r.sqlstate ?? null });
  }

  private selfFence(how: 'timer' | 'at_stop'): void {
    if (this.fenced || this.lost) return;
    this.fenced = true;
    this.halt();
    // em h + SF a conexão dedicada é destruída mesmo com batimento em voo (contenção sem o passo 3 se houver COMMIT)
    const destroyed = this.inflight ? this.d.envelope.abortLocal('heartbeat') : false;
    this.d.events('job.self_fenced', 'error', { ...this.ev, how, since_h_ms: this.d.clock.time.now() - this.lastH, destroyed_in_flight: destroyed });
    this.notifyLost();
  }

  /** Um ouvinte do `signal` que lance não pode interromper o encadeamento nem a parada. */
  private notifyLost(): void {
    try { this.onLost(); } catch { /* ouvinte do handler */ }
  }
}
