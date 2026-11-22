/**
 * Relógio injetável do worker (S0.2; decisão do PR 2a para os testes TPG, V3622-05 e N1).
 *
 * A leitura do tempo (`TimeSource`) e o agendamento de temporizadores (`Scheduler`) são interfaces separadas:
 * um teste pode mover o tempo sem disparar temporizadores, e disparar temporizadores só quando decide.
 * Em produção, `systemClock` delega a `Date.now`, `setTimeout` e `clearTimeout` globais, sem nenhuma mudança de
 * comportamento. Nada aqui toca em `setImmediate`, `process.nextTick` ou `queueMicrotask`, que continuam reais.
 *
 * No PR 2a nenhum código de produção usa este módulo; o controlador da pausa e a sonda (PR 2b) o recebem por injeção.
 */
export interface TimeSource {
  /** Milissegundos desde a época, como `Date.now()`. */
  now(): number;
}

export interface TimerHandle {
  readonly __timer: unique symbol;
}

export interface Scheduler {
  setTimer(delayMs: number, fn: () => void): TimerHandle;
  clearTimer(handle: TimerHandle): void;
}

export interface Clock {
  readonly time: TimeSource;
  readonly timers: Scheduler;
}

export const systemClock: Clock = Object.freeze({
  time: Object.freeze({ now: () => Date.now() }),
  timers: Object.freeze({
    setTimer: (delayMs: number, fn: () => void) => setTimeout(fn, delayMs) as unknown as TimerHandle,
    clearTimer: (h: TimerHandle) => clearTimeout(h as unknown as NodeJS.Timeout),
  }),
});
