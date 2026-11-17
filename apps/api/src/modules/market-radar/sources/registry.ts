import { InternalAdapter } from './internal.js';
import { PartnerFeedAdapter } from './partner-feed.js';
import type { MarketSourceAdapter } from './types.js';

const factories = new Map<string, () => MarketSourceAdapter>([
  ['tratofeito', () => new InternalAdapter()],
]);

/** Registra um adaptador. Fontes externas entram aqui, em PRs próprios, nunca importadas pelo núcleo. */
export const registerAdapter = (code: string, factory: () => MarketSourceAdapter) => { factories.set(code, factory); };
export const unregisterAdapter = (code: string) => { factories.delete(code); };
export const getAdapter = (code: string): MarketSourceAdapter | null => factories.get(code)?.() ?? null;

/** Adaptadores genéricos por TIPO de fonte (ex.: partner_feed): qualquer fonte desse tipo, sem registro por código. */
const kindFactories = new Map<string, (code: string) => MarketSourceAdapter>();
export const registerKindAdapter = (kind: string, factory: (code: string) => MarketSourceAdapter) => { kindFactories.set(kind, factory); };
/** Feed de arquivo: parceiro sem adaptador próprio registrado por código (usa o adaptador genérico). Só coleta quando há arquivo novo. */
export const isFileFeed = (s: { code: string; kind: string }) => s.kind === 'partner_feed' && !getAdapter(s.code);
/** Prefere o adaptador registrado para o código; senão, o adaptador do tipo da fonte. */
export const getAdapterFor = (s: { code: string; kind: string }): MarketSourceAdapter | null => getAdapter(s.code) ?? kindFactories.get(s.kind)?.(s.code) ?? null;

// Todo parceiro cadastrado como partner_feed usa o mesmo adaptador genérico.
registerKindAdapter('partner_feed', (code) => new PartnerFeedAdapter(code));
