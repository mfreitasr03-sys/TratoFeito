import type { DedicatedClient } from './dedicated-client.js';
import { UnitEnvelope, type ConnectionSource, type EnvelopeDeps } from './envelope.js';
import type { SqlStateLists } from './open-classify.js';
import { PauseController, type PauseControllerDeps } from './pause-controller.js';
import { OrphanSweep, type SweepDeps, type SweepRow, type WaitEventPredicate } from './sweep.js';

/**
 * Construtor interno do envoltório (SYSTEM_ARCHITECTURE §3.4, "Lista de teste" e "Entrada interna").
 *
 * Único ponto que aceita listas de SQLSTATE e o gancho `onRfqListenerInstall`. A S8 exige que este módulo só seja
 * importado pelo módulo de suporte a testes (`tests/support/protocol-test-factory.ts`) e que nenhum outro arquivo
 * estenda `UnitEnvelope`. O gancho, quando configurado, só pode fazer a instalação do ouvinte falhar (grupo 4).
 */
export interface InternalEnvelopeOptions {
  readonly lists: SqlStateLists;
  readonly onRfqListenerInstall?: () => void;
  /**
   * Fonte de conexão de teste no lugar do pool (decisão A-3 do PR 2c-1, opção A da L7): usada pelo TY3 (m19)(iii)(k),
   * em que o teste entrega ao envoltório uma conexão `tfp1:` com transação aberta por ele mesmo. Desvio de forma em
   * relação ao texto do TS ("gancho", "role"), registrado no CHANGELOG; o objetivo do caso não muda.
   */
  readonly connectionSource?: ConnectionSource;
}

export class InternalUnitEnvelope extends UnitEnvelope {
  constructor(deps: EnvelopeDeps, opts: InternalEnvelopeOptions) {
    super(deps);
    this.lists = Object.freeze({ group1: Object.freeze([...opts.lists.group1]), group2: Object.freeze([...opts.lists.group2]) });
    if (opts.onRfqListenerInstall) this.onRfqListenerInstall = opts.onRfqListenerInstall;
    if (opts.connectionSource) this.testConnectionSource = opts.connectionSource;
    this.sealTestPoints();
  }
}

/**
 * Varredura de teste: troca o predicado do evento de espera (no CI não há réplica; o processo preso fica em
 * `Timeout`/`PgSleep`, TY3 (m)) e permite injetar linhas sintéticas na fonte de dados das amostras (TY3 (m14)).
 * Restrita pela S8 como o resto deste módulo.
 */
export interface InternalSweepOptions {
  readonly waitEvent?: WaitEventPredicate;
  readonly injectRows?: (sample: number, rows: SweepRow[]) => SweepRow[];
  readonly injectReread?: (row: { pid: number; bs: string }) => string | null | undefined | 'real';
  readonly sampleDelayMs?: number;
}

export class InternalOrphanSweep extends OrphanSweep {
  private sampleNo = 0;
  constructor(deps: SweepDeps, private readonly opts: InternalSweepOptions) {
    super(deps);
    if (opts.waitEvent) this.waitEvent = Object.freeze({ ...opts.waitEvent });
    this.sealTestPoints();
  }

  protected override async sample(c: DedicatedClient, timeoutMs: number): Promise<SweepRow[]> {
    const n = (this.sampleNo % 3) + 1;
    this.sampleNo++;
    if (this.opts.sampleDelayMs) await new Promise((r) => setTimeout(r, this.opts.sampleDelayMs));
    const rows = await super.sample(c, timeoutMs);
    return this.opts.injectRows ? this.opts.injectRows(n, rows) : rows;
  }

  protected override async reread(c: DedicatedClient, row: { pid: number; bs: string }, timeoutMs: number): Promise<string | null | undefined> {
    if (!this.opts.injectReread) return super.reread(c, row, timeoutMs);
    const v = this.opts.injectReread(row);
    return v === 'real' ? super.reread(c, row, timeoutMs) : v;
  }
}

/** Controlador da pausa com os pontos de injeção do TPG4 e do TPG5. Restrito pela S8. */
export interface InternalPauseOptions {
  readonly onProbeClassified?: () => void;
  readonly onProbeConnectRequested?: () => void;
}

export class InternalPauseController extends PauseController {
  constructor(deps: PauseControllerDeps, opts: InternalPauseOptions) {
    super(deps);
    if (opts.onProbeClassified) this.onProbeClassified = opts.onProbeClassified;
    if (opts.onProbeConnectRequested) this.onProbeConnectRequested = opts.onProbeConnectRequested;
    this.sealTestPoints();
  }
}
