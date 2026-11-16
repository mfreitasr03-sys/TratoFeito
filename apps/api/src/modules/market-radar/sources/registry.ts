import { InternalAdapter } from './internal.js';
import type { MarketSourceAdapter } from './types.js';

const factories = new Map<string, () => MarketSourceAdapter>([
  ['tratofeito', () => new InternalAdapter()],
]);

/** Registra um adaptador. Fontes externas entram aqui, em PRs próprios, nunca importadas pelo núcleo. */
export const registerAdapter = (code: string, factory: () => MarketSourceAdapter) => { factories.set(code, factory); };
export const unregisterAdapter = (code: string) => { factories.delete(code); };
export const getAdapter = (code: string): MarketSourceAdapter | null => factories.get(code)?.() ?? null;
