/**
 * Cliente HTTP. Access token curto + refresh token com rotação (o servidor invalida o token usado).
 * O frontend nunca recebe chaves de provedores externos: IA e demais integrações vivem só no backend.
 */
const BASE = '/api';
const K = { access: 'tf.access', refresh: 'tf.refresh', store: 'tf.store' };

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string | null) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* modo privado */ } };

export const tokens = {
  get access() { return read(K.access); },
  get refresh() { return read(K.refresh); },
  set(a: string, r: string) { write(K.access, a); write(K.refresh, r); },
  clear() { write(K.access, null); write(K.refresh, null); },
};
export const storeSel = { get: () => read(K.store), set: (id: string | null) => write(K.store, id) };

/**
 * Prefixos B2B que recebem X-Store-Id automaticamente (item nº 10): fonte única, com
 * fronteira de segmento — /radar casa, /radarx não. Call sites não precisam mais de
 * flag manual; `store: false` suprime e `store: '<id>'` força uma loja específica.
 */
export const STORE_SCOPED_PREFIXES = ['/inventory', '/crm', '/billing', '/radar', '/credits', '/research', '/stores/current'] as const;

export function isStoreScopedPath(path: string): boolean {
  return STORE_SCOPED_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'error',
    public details?: any,
    /** Corpo JSON completo do erro, quando houver (ex.: pedido rejeitado B1). */
    public data?: any,
  ) { super(message); }
}

let refreshing: Promise<RefreshOutcome> | null = null;

/**
 * Resultado da renovação: 'ok' (par novo ou adotado de outra aba), 'denied'
 * (refresh recusado de forma definitiva — sessão acabou) ou 'transient'
 * (5xx/rede/429 — não prova nada sobre a sessão; reload não-destrutivo, nº 39,
 * mantém `me` e tokens em vez de deslogar por falha passageira).
 */
type RefreshOutcome = 'ok' | 'denied' | 'transient';

/**
 * Renovação com tolerância multi-aba (nº 39): os tokens vivem no localStorage
 * compartilhado entre abas. A renovação é serializada entre abas (Web Locks,
 * quando disponível); se outra aba já rotacionou, esta adota o par novo em vez
 * de reapresentar o token velho. Sem Web Locks, a adoção pós-falha cobre a
 * corrida residual, e o backend ainda tem a janela de tolerância do C2.
 */
async function tryRefresh(): Promise<RefreshOutcome> {
  const rt = tokens.refresh;
  if (!rt) return 'denied';
  refreshing ??= (async () => {
    const run = async (): Promise<RefreshOutcome> => {
      const current = tokens.refresh;
      if (!current) return 'denied';
      if (current !== rt) return 'ok'; // outra aba já renovou: adota o par dela
      try {
        const r = await fetch(`${BASE}/auth/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: current }) });
        if (!r.ok) {
          if (tokens.refresh !== current) return 'ok'; // outra aba rotacionou no meio: adota
          return r.status === 429 || r.status >= 500 ? 'transient' : 'denied';
        }
        const d = await r.json();
        tokens.set(d.accessToken, d.refreshToken);
        return 'ok';
      } catch {
        return tokens.refresh !== current ? 'ok' : 'transient';
      }
    };
    try {
      const locks = (navigator as any)?.locks;
      return locks?.request ? await locks.request('tf-refresh', run) : await run();
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

type Opts = { method?: string; body?: unknown; query?: Record<string, unknown>; store?: boolean | string; form?: FormData; raw?: boolean; file?: Blob /* corpo binário (ex.: CSV) */ };

export async function api<T = any>(path: string, o: Opts = {}, retry = true): Promise<T> {
  const qs = o.query ? Object.entries(o.query).filter(([, v]) => v !== undefined && v !== '' && v !== null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : '';
  const headers: Record<string, string> = {};
  if (tokens.access) headers.Authorization = `Bearer ${tokens.access}`;
  if (o.store !== false) { const s = typeof o.store === 'string' ? o.store : storeSel.get(); if (s && (typeof o.store === 'string' || isStoreScopedPath(path))) headers['X-Store-Id'] = s; }
  let body: BodyInit | undefined;
  if (o.form) body = o.form;
  else if (o.file) { headers['Content-Type'] = o.file.type || 'text/csv'; body = o.file; }
  else if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
  const res = await fetch(`${BASE}${path}${qs ? `?${qs}` : ''}`, { method: o.method ?? (body ? 'POST' : 'GET'), headers, body });
  if (res.status === 401 && retry && tokens.refresh) {
    const outcome = await tryRefresh();
    if (outcome === 'ok') return api<T>(path, o, false);
    if (outcome === 'transient') {
      // Falha passageira ao renovar não encerra a sessão (nº 39): sem
      // tf:unauthorized e com código próprio para o reload não limpar tokens.
      throw new ApiError(401, 'Sessão não pôde ser renovada agora', 'session_refresh_transient');
    }
  }
  if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('tf:unauthorized'));
  if (res.status === 204) return undefined as T;
  if (o.raw) { if (!res.ok) throw new ApiError(res.status, 'Falha na requisição'); return res as unknown as T; }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data?.error ?? {};
    const fieldMsg = e.details && typeof e.details === 'object' ? Object.values(e.details as Record<string, string[]>).flat()[0] : undefined;
    throw new ApiError(res.status, fieldMsg || e.message || 'Algo deu errado', e.code, e.details, data);
  }
  return data as T;
}

export async function download(path: string, query: Record<string, unknown>, filename: string) {
  const res = await api<Response>(path, { query, raw: true });
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
