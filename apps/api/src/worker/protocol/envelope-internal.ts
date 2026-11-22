import { UnitEnvelope, type EnvelopeDeps } from './envelope.js';
import type { SqlStateLists } from './open-classify.js';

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
}

export class InternalUnitEnvelope extends UnitEnvelope {
  constructor(deps: EnvelopeDeps, opts: InternalEnvelopeOptions) {
    super(deps);
    this.lists = Object.freeze({ group1: Object.freeze([...opts.lists.group1]), group2: Object.freeze([...opts.lists.group2]) });
    if (opts.onRfqListenerInstall) this.onRfqListenerInstall = opts.onRfqListenerInstall;
  }
}
