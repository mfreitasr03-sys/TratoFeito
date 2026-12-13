import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, storeSel, tokens } from './api';
import type { Me } from './types';

interface Summary { unreadNotifications: number; unreadMessages: number; favorites: number }
interface Ctx {
  me: Me | null; loading: boolean; summary: Summary;
  store: Me['stores'][number] | null; setStoreId: (id: string) => void;
  login: (email: string, password: string) => Promise<void>;
  register: (b: { name: string; email: string; password: string; phone?: string; city?: string; state?: string; acceptTerms: true }) => Promise<void>;
  logout: () => Promise<void>; reload: () => Promise<void>; refreshSummary: () => Promise<void>;
}
const C = createContext<Ctx>(null as unknown as Ctx);
export const useSession = () => useContext(C);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!tokens.access);
  const [summary, setSummary] = useState<Summary>({ unreadNotifications: 0, unreadMessages: 0, favorites: 0 });
  const [storeId, setSid] = useState<string | null>(storeSel.get());

  // Reload não-destrutivo (nº 39): só 401 após refresh falho limpa a sessão;
  // erro transitório (5xx/rede/timeout) mantém `me` e os tokens.
  const reload = useCallback(async () => {
    if (!tokens.access && !tokens.refresh) { setMe(null); setLoading(false); return; }
    try { setMe(await api<Me>('/me')); }
    catch (e) { if (e instanceof ApiError && e.status === 401 && e.code !== 'session_refresh_transient') { setMe(null); tokens.clear(); } }
    finally { setLoading(false); }
  }, []);
  const refreshSummary = useCallback(async () => {
    if (!tokens.access) return;
    try { setSummary(await api('/me/summary')); } catch { /* ignora */ }
  }, []);

  useEffect(() => { reload(); }, [reload]);
  useEffect(() => { if (me) refreshSummary(); }, [me, refreshSummary]);
  useEffect(() => {
    const h = () => { tokens.clear(); setMe(null); };
    window.addEventListener('tf:unauthorized', h);
    return () => window.removeEventListener('tf:unauthorized', h);
  }, []);

  // Sincronização multi-aba (nº 39): login/logout/rotação em outra aba reflete
  // aqui via evento `storage` (só dispara nas outras abas, sem loop).
  useEffect(() => {
    const h = (e: StorageEvent) => {
      if (e.key !== 'tf.access' && e.key !== 'tf.refresh') return;
      if (!tokens.access && !tokens.refresh) { setMe(null); return; }
      reload();
    };
    window.addEventListener('storage', h);
    return () => window.removeEventListener('storage', h);
  }, [reload]);

  // Tempo real (SSE autenticado por ticket de uso único). Reconecta com backoff.
  const es = useRef<EventSource | null>(null);
  useEffect(() => {
    if (!me) return;
    let stop = false; let timer: ReturnType<typeof setTimeout>;
    const connect = async (delay = 0) => {
      if (stop) return;
      try {
        const { ticket } = await api<{ ticket: string }>('/stream/ticket', { method: 'POST' });
        const src = new EventSource(`/api/stream?ticket=${encodeURIComponent(ticket)}`);
        es.current = src;
        for (const ev of ['message', 'read', 'conversation']) src.addEventListener(ev, (e) => {
          window.dispatchEvent(new CustomEvent('tf:rt', { detail: { event: ev, data: JSON.parse((e as MessageEvent).data) } }));
          refreshSummary();
        });
        src.onerror = () => { src.close(); if (!stop) timer = setTimeout(() => connect(Math.min(delay * 2 || 2000, 30000)), delay || 2000); };
      } catch { if (!stop) timer = setTimeout(() => connect(Math.min(delay * 2 || 2000, 30000)), delay || 2000); }
    };
    connect();
    return () => { stop = true; clearTimeout(timer); es.current?.close(); };
  }, [me?.user.id, refreshSummary]);

  const store = useMemo(() => me?.stores.find((s) => s.id === storeId) ?? me?.stores[0] ?? null, [me, storeId]);
  useEffect(() => { if (store) storeSel.set(store.id); }, [store]);

  const value: Ctx = {
    me, loading, summary, store,
    setStoreId: (id) => { storeSel.set(id); setSid(id); },
    login: async (email, password) => { const d = await api('/auth/login', { body: { email, password } }); tokens.set(d.accessToken, d.refreshToken); await reload(); },
    register: async (b) => { const d = await api('/auth/register', { body: b }); tokens.set(d.accessToken, d.refreshToken); await reload(); },
    logout: async () => { try { await api('/auth/logout', { body: { refreshToken: tokens.refresh } }); } catch { /* ok */ } tokens.clear(); storeSel.set(null); setMe(null); setSid(null); },
    reload, refreshSummary,
  };
  return <C.Provider value={value}>{children}</C.Provider>;
}
