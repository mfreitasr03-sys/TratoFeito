import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, storeSel, tokens } from '../lib/api';
import {
  RESEARCH_MENU_VISIBLE,
  ResearchRequestRejectedError,
  canAdminResearch,
  canReadResearch,
  canWriteResearch,
  researchApi,
  researchErrorPresentation,
  researchNavItems,
  researchPageParams,
  researchRoleAllows,
} from '../lib/research';

type Call = { url: string; init: RequestInit };
const calls: Call[] = [];
let handler: (url: string, init: RequestInit) => Response = () => json({ ok: true });

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  calls.length = 0;
  localStorage.clear();
  handler = () => json({ ok: true });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return handler(url, init);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cliente tipado /research — fundação B1', () => {
  it('lista projetos com paginação do contrato e X-Store-Id da fonte única', async () => {
    tokens.set('acc-1', 'ref-1');
    storeSel.set('loja-7');
    handler = () => json({ total: 0, page: 2, pageSize: 20, items: [] });

    await expect(researchApi.listProjects({ page: 2, status: 'active' })).resolves.toEqual({
      total: 0,
      page: 2,
      pageSize: 20,
      items: [],
    });
    expect(calls[0].url).toBe('/api/research/projects?page=2&pageSize=20&status=active');
    expect((calls[0].init.headers as Record<string, string>)['X-Store-Id']).toBe('loja-7');
    expect(calls[0].init.method).toBe('GET');
  });

  it('codifica IDs nos segmentos e desembrulha respostas de detalhe', async () => {
    handler = () => json({ project: { id: 'p/1', name: 'SUVs' } });
    await expect(researchApi.getProject('p/1')).resolves.toMatchObject({ id: 'p/1' });
    expect(calls[0].url).toBe('/api/research/projects/p%2F1');
  });

  it('preserva pedido e motivo da rejeição de negócio 422', async () => {
    const request = {
      id: 'req-1',
      storeId: 'loja-1',
      projectId: 'proj-1',
      agentId: 'agent-1',
      status: 'rejected',
      trigger: 'manual',
      plan: [],
      targetSnapshot: [],
      idempotencyKey: 'pedido-1',
      requestedBy: 'user-1',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    };
    handler = () => json({
      error: {
        code: 'request_rejected',
        message: 'Pedido rejeitado',
        details: { reasonCode: 'agent_not_active' },
      },
      request,
    }, 422);

    const error = await researchApi.createRequest('proj-1', 'agent-1', {
      idempotencyKey: 'pedido-1',
      plan: [{ seq: 1, tool: 'radar.indicator', inputRef: 'project:proj-1' }],
    }).catch((caught) => caught);

    expect(error).toBeInstanceOf(ResearchRequestRejectedError);
    expect(error).toMatchObject({ status: 422, reasonCode: 'agent_not_active', request });
    expect(researchErrorPresentation(error)).toMatchObject({
      kind: 'business-rejection',
      reasonCode: 'agent_not_active',
      request,
      message: 'O agente de pesquisa não está ativo.',
    });
  });

  it('normaliza paginação sem passar dos tetos do contrato', () => {
    expect(researchPageParams()).toEqual({ page: 1, pageSize: 20 });
    expect(researchPageParams({ page: 0, pageSize: 0 })).toEqual({ page: 1, pageSize: 1 });
    expect(researchPageParams({ page: 2_000_000, pageSize: 500 })).toEqual({
      page: 1_000_000,
      pageSize: 100,
    });
    expect(researchPageParams({ page: Number.NaN, pageSize: Number.POSITIVE_INFINITY })).toEqual({
      page: 1,
      pageSize: 20,
    });
  });
});

describe('papéis D2 e visibilidade I5', () => {
  it('seller lê, manager escreve e somente owner administra', () => {
    expect(canReadResearch('seller')).toBe(true);
    expect(canWriteResearch('seller')).toBe(false);
    expect(canAdminResearch('seller')).toBe(false);
    expect(canWriteResearch('manager')).toBe(true);
    expect(canAdminResearch('manager')).toBe(false);
    expect(canAdminResearch('owner')).toBe(true);
    expect(researchRoleAllows(null, 'seller')).toBe(false);
    expect(researchRoleAllows(undefined, 'seller')).toBe(false);
  });

  it('menu nasce oculto até a decisão de exposição', () => {
    expect(RESEARCH_MENU_VISIBLE).toBe(false);
    expect(researchNavItems()).toEqual([]);
    expect(researchNavItems(true)).toEqual([
      { to: '/lojista/projetos', label: 'Projetos de pesquisa', icon: 'search' },
    ]);
  });
});

describe('mapa único de erros research', () => {
  it.each([
    [400, 'validation_error', 'validation', false],
    [401, 'unauthorized', 'unauthorized', false],
    [403, 'forbidden', 'forbidden', false],
    [404, 'not_found', 'not-found', false],
    [409, 'conflict', 'conflict', false],
    [413, 'payload_too_large', 'too-large', false],
    [429, 'rate_limited', 'rate-limited', true],
    [503, 'service_unavailable', 'unavailable', true],
    [500, 'internal', 'transient', true],
  ] as const)('status %s vira %s', (status, code, kind, retryable) => {
    expect(researchErrorPresentation(new ApiError(status, 'mensagem do servidor', code)))
      .toMatchObject({ kind, retryable });
  });

  it('403 e 404 não vazam a mensagem de existência do servidor', () => {
    expect(researchErrorPresentation(new ApiError(403, 'projeto da outra loja', 'forbidden')).message)
      .toBe('Você não tem permissão para esta ação nesta loja.');
    expect(researchErrorPresentation(new ApiError(404, 'projeto da outra loja', 'not_found')).message)
      .toBe('O item procurado não foi encontrado.');
  });

  it('400 preserva erros por campo e 409 traduz teto/idempotência', () => {
    expect(researchErrorPresentation(new ApiError(400, 'Dados inválidos', 'validation_error', {
      name: ['obrigatório'],
      plan: 'inválido',
      ignored: [42],
    }))).toMatchObject({
      kind: 'validation',
      fieldErrors: { name: ['obrigatório'], plan: ['inválido'] },
    });
    expect(researchErrorPresentation(new ApiError(409, 'Limite', 'limit_exceeded', {
      resource: 'projetos por loja',
      limit: 50,
    })).message).toBe('Limite de projetos por loja atingido (50).');
    expect(researchErrorPresentation(new ApiError(409, 'conflito', 'idempotency_conflict')).message)
      .toContain('Recarregue a lista');
  });

  it('503 é estado honesto pré-A-HOM e rede é transitória', () => {
    expect(researchErrorPresentation(new ApiError(503, 'credencial ausente', 'service_unavailable')))
      .toMatchObject({
        kind: 'unavailable',
        title: 'Projetos de pesquisa indisponíveis',
        message: 'Projetos de pesquisa indisponíveis neste ambiente no momento.',
      });
    expect(researchErrorPresentation(new TypeError('network'))).toMatchObject({
      kind: 'transient',
      retryable: true,
    });
  });

  it('401 transitório de refresh preserva a sessão, sem dizer expirada', () => {
    expect(researchErrorPresentation(
      new ApiError(401, 'Sessão não pôde ser renovada agora', 'session_refresh_transient'),
    )).toMatchObject({ kind: 'transient', title: 'Sessão preservada', retryable: true });
  });
});
