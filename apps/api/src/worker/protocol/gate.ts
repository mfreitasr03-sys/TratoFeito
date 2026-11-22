import type { TimeSource } from '../../shared/clock.js';
import type { OrphanRegistry } from './channels.js';

/**
 * Portão de trabalho novo (SYSTEM_ARCHITECTURE §3.4, "Portão de trabalho novo" e "Janela de boot").
 * Claim, sonda e recuperação só começam se: o conjunto de órfãos do processo está vazio; a janela de boot
 * (boot + QT) já passou; e a última varredura, iniciada depois da janela, terminou com sucesso sem órfão `SyncRep`.
 * Sem varredura, ou com a última em falha, o portão fica fechado.
 */
export interface SweepRecord {
  readonly ok: boolean;
  readonly orphanFound: boolean;
  /** Instante de início da varredura. */
  readonly startedAt: number;
}

export class WorkGate {
  private last: SweepRecord | undefined;
  private closedSince: number | undefined;

  constructor(private readonly time: TimeSource, readonly bootAt: number, private readonly bootWindowMs: number, private readonly orphans: OrphanRegistry) {
    this.closedSince = bootAt;
  }

  inBootWindow(at = this.time.now()): boolean { return at < this.bootAt + this.bootWindowMs; }

  recordSweep(r: SweepRecord): void {
    this.last = r;
    this.track();
  }

  get lastSweep(): SweepRecord | undefined { return this.last; }

  /** Última varredura com sucesso, sem órfão, iniciada depois da janela de boot (condição 1 da saída da pausa). */
  sweepClear(): boolean {
    const l = this.last;
    return !!l && l.ok && !l.orphanFound && !this.inBootWindow(l.startedAt);
  }

  isOpen(): boolean {
    const open = this.orphans.isEmpty && !this.inBootWindow() && this.sweepClear();
    return open;
  }

  /** Há quanto tempo o portão está fechado (campo do `worker.foreign_role_session`). */
  closedForMs(): number {
    this.track();
    return this.closedSince === undefined ? 0 : this.time.now() - this.closedSince;
  }

  private track(): void {
    const open = this.isOpen();
    if (open) this.closedSince = undefined;
    else if (this.closedSince === undefined) this.closedSince = this.time.now();
  }
}
