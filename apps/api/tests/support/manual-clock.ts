/**
 * Relógio manual dos testes TPG (PR 2a; V3622-05 e N1). Implementa `Clock` sem fake timers globais:
 * - `advanceTime(ms)` só move o tempo lido por `time.now()`; **nunca** dispara temporizadores;
 * - `runDueTimers()` dispara, de forma síncrona e na ordem (vencimento, depois agendamento), só os temporizadores
 *   vencidos no instante atual, e só quando o teste chama;
 * - `setImmediate`, `process.nextTick` e `queueMicrotask` ficam reais (nada global é substituído).
 *
 * Regra do TPG4 (posição do avanço): o teste avança o tempo **antes** de montar o estado inicial (antes da captura de
 * `g` pela sonda) e não chama `advanceTime` nem `runDueTimers` entre o gatilho e a leitura.
 */
import type { Clock, Scheduler, TimeSource, TimerHandle } from '../../src/shared/clock.js';

/** `setImmediate` real, capturado na carga do módulo: continua real mesmo se alguém instalar fake timers depois. */
export const realSetImmediate = globalThis.setImmediate;

interface Pending { id: number; due: number; order: number; fn: () => void }

export class ManualClock implements Clock {
  private current: number;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  readonly time: TimeSource;
  readonly timers: Scheduler;

  constructor(startMs = Date.UTC(2026, 0, 1)) {
    this.current = startMs;
    this.time = { now: () => this.current };
    this.timers = {
      setTimer: (delayMs, fn) => {
        // mesma normalização do `setTimeout` do Node: atraso não finito, menor que 1 ou maior que 2^31-1 vira 1 ms
        // (PR2A-11: um prazo já vencido não pode reprovar no teste e passar em produção)
        const d = Number.isFinite(delayMs) && delayMs >= 1 && delayMs <= 2_147_483_647 ? delayMs : 1;
        const id = ++this.seq;
        this.pending.set(id, { id, due: this.current + d, order: id, fn });
        return { id } as unknown as TimerHandle;
      },
      clearTimer: (h) => { this.pending.delete((h as unknown as { id: number }).id); },
    };
  }

  /** Move o tempo sem disparar nada. */
  advanceTime(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) throw new Error(`avanço inválido: ${ms}`);
    this.current += ms;
  }

  /** Dispara os temporizadores vencidos agora (inclusive os que eles agendarem já vencidos), até `limit`. Devolve quantos. */
  runDueTimers(limit = 1000): number {
    let n = 0;
    for (;;) {
      const due = [...this.pending.values()].filter((p) => p.due <= this.current).sort((a, b) => a.due - b.due || a.order - b.order);
      if (!due.length) return n;
      if (n >= limit) throw new Error('runDueTimers: limite de disparos atingido (laço de temporizadores?)');
      const next = due[0];
      this.pending.delete(next.id);
      next.fn();
      n++;
    }
  }

  /** Vencimentos pendentes (para asserções). */
  pendingDue(): number[] {
    return [...this.pending.values()].map((p) => p.due).sort((a, b) => a - b);
  }
}

/** Sinal resolvido uma única vez (por exemplo, o `triggerDone` do TPG4). */
export function signal(): { promise: Promise<void>; resolve: () => void; resolved: () => boolean } {
  let done = false;
  let res!: () => void;
  const promise = new Promise<void>((r) => { res = r; });
  return { promise, resolve: () => { done = true; res(); }, resolved: () => done };
}

/** Uma volta de macrotarefa com o `setImmediate` real. */
export function macrotaskTurn(): Promise<void> {
  return new Promise((r) => realSetImmediate(r));
}
