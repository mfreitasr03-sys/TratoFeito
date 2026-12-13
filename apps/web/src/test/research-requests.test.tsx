import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import type {
  ResearchAgent, ResearchAnnotation, ResearchProject, ResearchRequest, ResearchTarget,
} from '../lib/research';
import { ResearchRequestRejectedError } from '../lib/research';
import {
  ResearchRequestCreatePage,
  ResearchRequestDetailPage,
  ResearchRequests,
  newIdempotencyKey,
} from '../pages/seller/ResearchRequests';

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  getAgent: vi.fn(),
  listTargets: vi.fn(),
  listRequests: vi.fn(),
  createRequest: vi.fn(),
  getRequest: vi.fn(),
  recordRequest: vi.fn(),
  withdrawRequest: vi.fn(),
  listAnnotations: vi.fn(),
  createAnnotation: vi.fn(),
}));
let mockStore: { id: string; name: string; role: 'seller' | 'manager' | 'owner' } = {
  id: 'loja-1', name: 'Loja Teste', role: 'owner',
};

vi.mock('../lib/session', () => ({ useSession: () => ({ store: mockStore }) }));
vi.mock('../lib/research', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/research')>();
  return { ...actual, researchApi: { ...actual.researchApi, ...mocks } };
});

function project(overrides: Partial<ResearchProject> = {}): ResearchProject {
  return {
    id: 'proj-1', storeId: 'loja-1', name: 'SUVs seminovos', description: null,
    status: 'active', createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z', updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function agent(overrides: Partial<ResearchAgent> = {}): ResearchAgent {
  return {
    id: 'agente-1', storeId: 'loja-1', projectId: 'proj-1', type: 'research',
    status: 'active', objective: 'Registrar intenção de acompanhar indicadores',
    tools: ['radar.indicator', 'inventory.read'], limits: {},
    createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z', updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function target(overrides: Partial<ResearchTarget> = {}): ResearchTarget {
  return {
    id: 'alvo-1', storeId: 'loja-1', projectId: 'proj-1', name: 'Compass 2022',
    category: 'car', brandKey: 'jeep', modelKey: 'compass', brand: 'Jeep', model: 'Compass',
    versionKey: null, modelYearMin: 2022, modelYearMax: null, priceMinCents: null,
    priceMaxCents: null, mileageMin: null, mileageMax: null, fuel: 'flex',
    transmission: 'automatic', state: 'SP', city: 'São Paulo', sellerType: null,
    features: [], enabled: true, extra: {}, createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z', updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function request(overrides: Partial<ResearchRequest> = {}): ResearchRequest {
  return {
    id: 'pedido-1', storeId: 'loja-1', projectId: 'proj-1', agentId: 'agente-1',
    status: 'requested', trigger: 'manual',
    plan: [{ seq: 1, tool: 'radar.indicator', inputRef: 'target:alvo-1' }],
    targetSnapshot: [{
      targetId: 'alvo-1', name: 'Compass 2022', enabled: true, category: 'car',
      brandKey: 'jeep', modelKey: 'compass', versionKey: null, modelYearMin: 2022,
      modelYearMax: null, priceMinCents: null, priceMaxCents: null, mileageMin: null,
      mileageMax: null, fuel: 'flex', transmission: 'automatic', state: 'SP',
      city: 'São Paulo', sellerType: null, features: [],
    }],
    idempotencyKey: 'chave-1', requestedBy: 'user-1',
    createdAt: '2026-12-13T04:00:00.000Z', updatedAt: '2026-12-13T04:00:00.000Z',
    ...overrides,
  };
}

function annotation(overrides: Partial<ResearchAnnotation> = {}): ResearchAnnotation {
  return {
    id: 'nota-1', storeId: 'loja-1', projectId: 'proj-1', agentId: 'agente-1',
    requestId: 'pedido-1', kind: 'note', source: 'manual',
    payload: { text: 'Contexto para revisão' }, createdBy: 'user-1',
    createdAt: '2026-12-13T04:10:00.000Z',
    ...overrides,
  };
}

const base = '/lojista/projetos/proj-1/agentes/agente-1';

function renderList() {
  return render(
    <MemoryRouter initialEntries={[`${base}/pedidos`]}>
      <Routes>
        <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos" element={<ResearchRequests />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderCreate() {
  return render(
    <MemoryRouter initialEntries={[`${base}/pedidos/novo`]}>
      <Routes>
        <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/novo" element={<ResearchRequestCreatePage />} />
        <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/:requestId" element={<p>Detalhe do pedido</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderDetail(state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: `${base}/pedidos/pedido-1`, state }]}>
      <Routes>
        <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/:requestId" element={<ResearchRequestDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mockStore = { id: 'loja-1', name: 'Loja Teste', role: 'owner' };
  mocks.getProject.mockResolvedValue(project());
  mocks.getAgent.mockResolvedValue(agent());
  mocks.listTargets.mockResolvedValue({ total: 1, page: 1, pageSize: 100, items: [target()] });
  mocks.listAnnotations.mockResolvedValue({ total: 0, page: 1, pageSize: 20, items: [] });
});

describe('pedidos e anotações — fatia 4', () => {
  it('chave de idempotência no padrão do contrato', () => {
    expect(newIdempotencyKey()).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,119}$/);
  });

  it('lista com filtro e seller sem escrita', async () => {
    mockStore = { ...mockStore, role: 'seller' };
    mocks.listRequests.mockResolvedValue({ total: 1, page: 1, pageSize: 20, items: [request()] });
    renderList();

    expect(await screen.findByRole('link', { name: /pedido de/i })).toBeInTheDocument();
    expect(screen.getByText('Registrado (aguardando)')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Novo pedido manual' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rejeitados' }));
    await waitFor(() => expect(mocks.listRequests).toHaveBeenLastCalledWith(
      'proj-1', 'agente-1', expect.objectContaining({ status: 'rejected' }),
    ));
  });

  it('construtor só com ferramentas do agente e referência por seletor; retentativa reutiliza a chave', async () => {
    mocks.createRequest
      .mockRejectedValueOnce(new ApiError(503, 'indisponível', 'unavailable'))
      .mockResolvedValueOnce(request());
    renderCreate();

    const toolSelect = await screen.findByLabelText('Ferramenta do passo 1');
    expect(screen.getByRole('option', { name: /indicadores do radar/i })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /leitura de leads/i })).not.toBeInTheDocument();
    fireEvent.change(toolSelect, { target: { value: 'inventory.read' } });
    const refSelect = await screen.findByLabelText('Referência do passo 1');
    await screen.findByRole('option', { name: 'Alvo: Compass 2022' });
    fireEvent.change(refSelect, { target: { value: 'target:alvo-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar passo' }));
    expect(screen.getByLabelText('Ferramenta do passo 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remover passo 2' }));

    fireEvent.click(screen.getByRole('button', { name: 'Registrar pedido manual' }));
    expect(await screen.findByText(/enviar de novo reutiliza o mesmo registro/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Registrar pedido manual' }));
    expect(await screen.findByText('Detalhe do pedido')).toBeInTheDocument();

    expect(mocks.createRequest).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.createRequest.mock.calls;
    expect(first[2].idempotencyKey).toBe(second[2].idempotencyKey);
    expect(first[2].plan).toEqual([{ seq: 1, tool: 'inventory.read', inputRef: 'target:alvo-1' }]);
  });

  it('agente sem ferramentas orienta configurar antes', async () => {
    mocks.getAgent.mockResolvedValue(agent({ tools: [] }));
    renderCreate();
    expect(await screen.findByText('Agente sem ferramentas configuradas')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configurar agente de pesquisa' })).toBeInTheDocument();
  });

  it('422 leva ao detalhe com motivo traduzido', async () => {
    mocks.getAgent.mockResolvedValue(agent({ status: 'paused' }));
    mocks.createRequest.mockRejectedValue(new ResearchRequestRejectedError(
      'Pedido rejeitado', 'agent_not_active', request({ status: 'rejected' }),
      { reasonCode: 'agent_not_active' },
      { request: request({ status: 'rejected' }) },
    ));
    mocks.getRequest.mockResolvedValue(request({ status: 'rejected' }));
    render(
      <MemoryRouter initialEntries={[`${base}/pedidos/novo`]}>
        <Routes>
          <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/novo" element={<ResearchRequestCreatePage />} />
          <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/:requestId" element={<ResearchRequestDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/agente não está ativo/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Registrar pedido manual' }));
    // Fatia 5: envio sabidamente rejeitado exige confirmação explícita.
    expect(mocks.createRequest).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Registrar e aceitar a rejeição' }));
    expect(await screen.findByText(/o agente de pesquisa não está ativo/i)).toBeInTheDocument();
    expect(await screen.findByText('Rejeitado')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Registrar anotação' })).not.toBeInTheDocument();
  });

  it('detalhe com plano, snapshot, confirmar e anotar nota e referência da cadeia', async () => {
    mocks.getRequest.mockResolvedValue(request());
    mocks.recordRequest.mockResolvedValue(request({ status: 'recorded' }));
    mocks.createAnnotation
      .mockResolvedValueOnce(annotation())
      .mockResolvedValueOnce(annotation({
        id: 'ref-1', kind: 'reference',
        payload: { referenceType: 'target', referenceId: 'alvo-1', label: 'Alvo principal' },
      }));
    renderDetail();

    expect(await screen.findByText(/passo 1: indicadores do radar/i)).toBeInTheDocument();
    expect(screen.getByText('Referência: Alvo: Compass 2022')).toBeInTheDocument();
    expect(screen.getByText(/fotografia dos alvos no registro \(1\)/i)).toBeInTheDocument();
    expect(screen.getByText(/não cole dados pessoais/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Texto da nota'), { target: { value: 'Contexto para revisão' } });
    fireEvent.click(screen.getByRole('button', { name: 'Registrar anotação' }));
    expect(await screen.findByText('Contexto para revisão')).toBeInTheDocument();
    expect(mocks.createAnnotation).toHaveBeenLastCalledWith(
      'proj-1', 'agente-1', 'pedido-1', { kind: 'note', text: 'Contexto para revisão' },
    );

    fireEvent.change(screen.getByLabelText('Tipo de anotação'), { target: { value: 'reference' } });
    await screen.findByRole('option', { name: 'Alvo: Compass 2022' });
    fireEvent.change(screen.getByLabelText('Rótulo (opcional)'), { target: { value: 'Alvo principal' } });
    fireEvent.click(screen.getByRole('button', { name: 'Registrar anotação' }));
    expect(await screen.findByText('Alvo principal')).toBeInTheDocument();
    expect(mocks.createAnnotation).toHaveBeenLastCalledWith(
      'proj-1', 'agente-1', 'pedido-1',
      { kind: 'reference', referenceType: 'target', referenceId: 'alvo-1', label: 'Alvo principal' },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Confirmar no registro' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirmar no registro' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirmar no registro' }));
    await waitFor(() => expect(mocks.recordRequest).toHaveBeenCalledWith('proj-1', 'agente-1', 'pedido-1'));
    expect(await screen.findByText('Confirmado no registro')).toBeInTheDocument();
  });

  it('PII recusada pela API vira mensagem clara e pedido retirado não anota', async () => {
    mocks.getRequest.mockResolvedValue(request());
    mocks.createAnnotation.mockRejectedValue(new ApiError(
      400, 'dados inválidos', 'validation', { text: ['payload não pode conter PII copiada'] },
    ));
    renderDetail();

    fireEvent.change(await screen.findByLabelText('Texto da nota'), {
      target: { value: 'falar com pessoa@exemplo.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Registrar anotação' }));
    expect(await screen.findByText(/remova o dado pessoal/i)).toBeInTheDocument();
  });

  it('pedido retirado: histórico legível, sem anotação nova, seller lê', async () => {
    mockStore = { ...mockStore, role: 'seller' };
    mocks.getRequest.mockResolvedValue(request({ status: 'withdrawn' }));
    mocks.listAnnotations.mockResolvedValue({ total: 1, page: 1, pageSize: 20, items: [annotation()] });
    renderDetail();

    expect(await screen.findByText('Contexto para revisão')).toBeInTheDocument();
    expect(screen.getByText('Retirado')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Registrar anotação' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retirar pedido' })).not.toBeInTheDocument();
  });
});
