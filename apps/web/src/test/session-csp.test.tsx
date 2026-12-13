import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { CSP, cspMetaTag } from '../lib/csp';
import { tokens } from '../lib/api';
import { SessionProvider, useSession } from '../lib/session';

/** C1 (nº 38): CSP da SPA. Nº 39: reload não-destrutivo. */

describe('C1 — CSP da SPA', () => {
  it('script só da própria origem, sem origem de script externa', () => {
    expect(CSP).toContain("default-src 'self'");
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).not.toMatch(/script-src[^;]*unsafe/);
    expect(CSP).toContain("object-src 'none'");
    expect(CSP).toContain("base-uri 'self'");
    expect(CSP).toContain('https://fonts.googleapis.com');
    expect(CSP).toContain('https://fonts.gstatic.com');
    expect(cspMetaTag()).toContain('http-equiv="Content-Security-Policy"');
  });
});

const ME = {
  user: { id: 'u1', name: 'Ana', email: 'ana@teste.dev', isPlatformAdmin: false, emailVerified: true },
  stores: [], environments: { buyer: true, seller: false, admin: false },
};

function Probe() {
  const { me, loading } = useSession();
  return <div>{loading ? 'carregando' : me ? `logado:${me.user.name}` : 'deslogado'}</div>;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('nº 39 — reload não-destrutivo', () => {
  it('GET /me com 500 mantém sessão e tokens', async () => {
    tokens.set('acc-1', 'ref-1');
    let meCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/me/summary')) return json({});
      if (String(url).includes('/me')) { meCalls++; return meCalls === 1 ? json(ME) : json({ error: { message: 'boom' } }, 500); }
      return json({});
    }));
    const { rerender } = render(<SessionProvider><Probe /></SessionProvider>);
    await screen.findByText('logado:Ana');
    // força novo reload via evento de outra aba (rotação de token)
    window.dispatchEvent(new StorageEvent('storage', { key: 'tf.refresh' }));
    await waitFor(() => expect(meCalls).toBeGreaterThan(1));
    expect(screen.getByText('logado:Ana')).toBeInTheDocument();
    expect(tokens.access).toBe('acc-1');
    expect(tokens.refresh).toBe('ref-1');
    rerender(<></>);
  });

  it('GET /me com 401 após refresh falho limpa a sessão', async () => {
    tokens.set('acc-1', 'ref-1');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/auth/refresh')) return json({ error: { message: 'expirada' } }, 401);
      return json({ error: { message: 'não autorizado' } }, 401);
    }));
    render(<SessionProvider><Probe /></SessionProvider>);
    await screen.findByText('deslogado');
    expect(tokens.access).toBeNull();
    expect(tokens.refresh).toBeNull();
  });

  it('erro de rede no GET /me mantém tokens', async () => {
    tokens.set('acc-1', 'ref-1');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network'); }));
    render(<SessionProvider><Probe /></SessionProvider>);
    await waitFor(() => expect(screen.queryByText('carregando')).not.toBeInTheDocument());
    expect(tokens.access).toBe('acc-1');
    expect(tokens.refresh).toBe('ref-1');
  });
});
