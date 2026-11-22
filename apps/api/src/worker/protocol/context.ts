import { AsyncLocalStorage } from 'node:async_hooks';
import type { UnitKind } from './unit-kinds.js';

/**
 * Contexto de execução para o R2 (TEST_STRATEGY, TCOV): maquinaria do protocolo, unidade, handler do caminho J e
 * handler fora do protocolo. Em produção é só metadado; nenhum comportamento depende dele.
 */
export type ProtocolContext =
  | { readonly kind: 'machinery'; readonly activity: string }
  | { readonly kind: 'unit'; readonly unitKind: UnitKind }
  | { readonly kind: 'handler_j' }
  | { readonly kind: 'handler_outside' };

const storage = new AsyncLocalStorage<ProtocolContext>();

export function runInProtocolContext<T>(ctx: ProtocolContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentProtocolContext(): ProtocolContext | undefined {
  return storage.getStore();
}
