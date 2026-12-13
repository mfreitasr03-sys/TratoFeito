import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ApiError, api, isStoreScopedPath, storeSel, tokens } from '../lib/api';

type Call = { url: string; init: RequestInit };
const calls: Call[] = [];
let handler: (url: string) => Response = () =>
  new Response(JSON.stringify({ ok: true }), { status: 200 });

function mockFetch() {
  return vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return handler(url);
  });
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  calls.length = 0;
  localStorage.clear();
  vi.stubGlobal('fetch', mockFetch());
  handler = () => json({ ok: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('api() — montagem da requisição', () => {
  it('monta a query descartando undefined, vazio e nulo', async () => {
    await api('/vehicles', { query: { q: 'gol', page: 2, empty: '', nil: null, undef: undefined } });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/vehicles?q=gol&page=2');
    expect(calls[0].init.method).toBe('GET');
  });

  it('envia o token de acesso e o X-Store-Id quando há loja selecionada', async () => {
    tokens.set('acc-1', 'ref-1');
    storeSel.set('loja-7');
    await api('/inventory');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer acc-1');
    expect(headers['X-Store-Id']).toBe('loja-7');
  });

  it('centraliza X-Store-Id nos prefixos B2B, incluindo radar/credits/research (nº 10)', async () => {
    storeSel.set('loja-7');
    for (const path of ['/inventory/vehicles', '/crm/leads', '/billing/subscription', '/radar/overview', '/credits', '/research/projects', '/stores/current']) {
      calls.length = 0;
      await api(path);
      expect((calls[0].init.headers as Record<string, string>)['X-Store-Id'], path).toBe('loja-7');
    }
    for (const path of ['/vehicles', '/market', '/radarx', '/researchx', '/stores', '/auth/login']) {
      calls.length = 0;
      await api(path);
      expect((calls[0].init.headers as Record<string, string>)['X-Store-Id'], path).toBeUndefined();
    }
    expect(isStoreScopedPath('/research')).toBe(true);
    expect(isStoreScopedPath('/researchx')).toBe(false);
  });

  it('store:false suprime e store:<id> força uma loja específica', async () => {
    storeSel.set('loja-7');
    await api('/radar/overview', { store: false });
    expect((calls[0].init.headers as Record<string, string>)['X-Store-Id']).toBeUndefined();
    calls.length = 0;
    await api('/vehicles', { store: 'loja-9' });
    expect((calls[0].init.headers as Record<string, string>)['X-Store-Id']).toBe('loja-9');
  });

  it('não envia X-Store-Id em rota pública sem loja', async () => {
    await api('/vehicles');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['X-Store-Id']).toBeUndefined();
  });

  it('serializa o corpo como JSON e usa POST', async () => {
    await api('/leads', { body: { name: 'Ana' } });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(calls[0].init.method).toBe('POST');
    expect(headers['Content-Type']).toBe('application/json');
    expect(calls[0].init.body).toBe(JSON.stringify({ name: 'Ana' }));
  });

  it('204 devolve undefined sem tentar ler JSON', async () => {
    handler = () => new Response(null, { status: 204 });
    await expect(api('/vehicles/1', { method: 'DELETE' })).resolves.toBeUndefined();
  });
});

describe('api() — 401 e refresh rotativo', () => {
  it('tenta o refresh uma vez e repete a chamada original', async () => {
    tokens.set('acc-antigo', 'ref-1');
    let n = 0;
    handler = (url) => {
      n += 1;
      if (url === '/api/auth/refresh') return json({ accessToken: 'acc-novo', refreshToken: 'ref-2' });
      if (n === 1) return json({ error: { message: 'expirado' } }, 401);
      return json({ ok: true });
    };
    const out = await api<{ ok: boolean }>('/vehicles');
    expect(out).toEqual({ ok: true });
    expect(tokens.access).toBe('acc-novo');
    expect(calls.map((c) => c.url)).toEqual(['/api/vehicles', '/api/auth/refresh', '/api/vehicles']);
  });

  it('refresh transitório (500) não encerra a sessão: sem tf:unauthorized, tokens mantidos', async () => {
    tokens.set('acc-antigo', 'ref-1');
    const onUnauthorized = vi.fn();
    window.addEventListener('tf:unauthorized', onUnauthorized);
    handler = (url) => url === '/api/auth/refresh'
      ? json({ error: { message: 'erro interno' } }, 500)
      : json({ error: { message: 'expirado' } }, 401);
    await expect(api('/me')).rejects.toMatchObject({ status: 401, code: 'session_refresh_transient' });
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(tokens.access).toBe('acc-antigo');
    expect(tokens.refresh).toBe('ref-1');
    window.removeEventListener('tf:unauthorized', onUnauthorized);
  });

  it('refresh recusado (401) encerra a sessão: dispara tf:unauthorized', async () => {
    tokens.set('acc-antigo', 'ref-1');
    const onUnauthorized = vi.fn();
    window.addEventListener('tf:unauthorized', onUnauthorized);
    handler = () => json({ error: { message: 'sessão expirada' } }, 401);
    await expect(api('/me')).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    window.removeEventListener('tf:unauthorized', onUnauthorized);
  });

  it('sem refresh token, lança ApiError 401 e dispara tf:unauthorized', async () => {
    const onUnauthorized = vi.fn();
    window.addEventListener('tf:unauthorized', onUnauthorized);
    handler = () => json({ error: { message: 'não autorizado', code: 'unauthorized' } }, 401);
    await expect(api('/vehicles')).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    window.removeEventListener('tf:unauthorized', onUnauthorized);
  });
});

describe('api() — erros', () => {
  it('usa a primeira mensagem de campo do corpo de erro', async () => {
    handler = () =>
      json({ error: { message: 'validação', code: 'validation', details: { price: ['obrigatório'] } } }, 422);
    const err = await api('/vehicles', { body: {} }).catch((e) => e as ApiError);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(422);
    expect(err.code).toBe('validation');
    expect(err.message).toBe('obrigatório');
  });

  it('cai para a mensagem genérica quando o corpo não tem erro', async () => {
    handler = () => new Response('não-json', { status: 500 });
    const err = await api('/vehicles').catch((e) => e as ApiError);
    expect(err.status).toBe(500);
    expect(err.message).toBe('Algo deu errado');
  });
});

describe('api() — tolerância multi-aba no refresh (nº 39)', () => {
  it('se outra aba rotacionou durante a renovação, adota o par novo sem deslogar', async () => {
    tokens.set('acc-velho', 'ref-velho');
    let vehicles = 0;
    handler = (url) => {
      if (url.includes('/auth/refresh')) {
        // outra aba venceu a corrida e gravou o par novo no localStorage
        tokens.set('acc-novo', 'ref-novo');
        return json({ error: { message: 'sessão expirada' } }, 401);
      }
      vehicles++;
      return vehicles === 1 ? json({ error: { message: 'não autorizado' } }, 401) : json({ ok: true });
    };
    await expect(api('/vehicles')).resolves.toEqual({ ok: true });
    expect(tokens.refresh).toBe('ref-novo');
  });
});
