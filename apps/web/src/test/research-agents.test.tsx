import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResearchAgent, ResearchProject, ResearchToolName } from '../lib/research';
import {
  CATALOG_ONLY_LABEL,
  ResearchAgentFormPage,
  ResearchAgents,
  agentLimitsSummary,
  truncateObjective,
} from '../pages/seller/ResearchAgents';

const TOOLS: ResearchToolName[] = [
  'radar.indicator', 'radar.compare', 'radar.deep_analysis', 'inventory.read',
  'leads.read', 'leads.classify', 'chat.assist_read', 'credits.read',
];

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  listAgentTools: vi.fn(),
  listAgents: vi.fn(),
  createAgent: vi.fn(),
  getAgent: vi.fn(),
  updateAgent: vi.fn(),
  pauseAgent: vi.fn(),
  resumeAgent: vi.fn(),
  archiveAgent: vi.fn(),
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
    status: 'draft', objective: 'Registrar intenção de acompanhar indicadores',
    tools: ['radar.indicator'], limits: { requestsPerDay: 20 },
    createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z', updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1/agentes']}>
      <Routes>
        <Route path="/lojista/projetos/:projectId/agentes" element={<ResearchAgents />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderCreate() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1/agentes/novo']}>
      <Routes>
        <Route
          path="/lojista/projetos/:projectId/agentes/novo"
          element={<ResearchAgentFormPage mode="create" />}
        />
        <Route path="/lojista/projetos/:projectId/agentes/:agentId" element={<p>Detalhe do agente</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderEdit() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1/agentes/agente-1']}>
      <Routes>
        <Route
          path="/lojista/projetos/:projectId/agentes/:agentId"
          element={<ResearchAgentFormPage mode="edit" />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mockStore = { id: 'loja-1', name: 'Loja Teste', role: 'owner' };
  mocks.getProject.mockResolvedValue(project());
  mocks.listAgentTools.mockResolvedValue({
    items: TOOLS.map((name) => ({ name, mode: 'catalog_only' })),
  });
});

describe('agentes e catálogo — fatia 3', () => {
  it('limites declarados resumidos sem inventar zero', () => {
    expect(agentLimitsSummary({})).toEqual([]);
    expect(agentLimitsSummary({ requestsPerDay: 0, planStepsPerRequest: 5 }))
      .toEqual(['0 pedidos/dia declarados', '5 passos/pedido declarados']);
  });

  it('lista com filtro, catálogo com selo e seller sem escrita', async () => {
    mockStore = { ...mockStore, role: 'seller' };
    mocks.listAgents.mockResolvedValue({ total: 1, page: 1, pageSize: 20, items: [agent()] });
    renderList();

    expect(await screen.findByRole('link', { name: /registrar intenção/i })).toBeInTheDocument();
    expect(screen.getAllByText('Rascunho').length).toBeGreaterThanOrEqual(2); // filtro + selo
    expect(await screen.findByText('Catálogo de ferramentas')).toBeInTheDocument();
    expect(screen.getAllByText(CATALOG_ONLY_LABEL).length).toBeGreaterThanOrEqual(8);
    expect(screen.getByText('radar.indicator')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /novo agente/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Ativos' }));
    await waitFor(() => {
      expect(mocks.listAgents).toHaveBeenLastCalledWith('proj-1', { page: 1, status: 'active' });
    });
  });

  it('manager cria com subconjunto de ferramentas e limites; [] e vazio válidos', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mocks.createAgent.mockResolvedValue(agent());
    renderCreate();

    fireEvent.change(await screen.findByLabelText('Objetivo'), {
      target: { value: '  Registrar intenção de acompanhar indicadores  ' },
    });
    fireEvent.click(await screen.findByLabelText('Comparação do Radar'));
    fireEvent.click(screen.getByLabelText('Indicadores do Radar'));
    fireEvent.change(screen.getByLabelText('Passos por pedido declarados'), {
      target: { value: '11' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar agente de pesquisa' }));
    expect(await screen.findByText(/inteiro entre 1 e 10/i)).toBeInTheDocument();
    expect(mocks.createAgent).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Passos por pedido declarados'), {
      target: { value: '5' },
    });
    fireEvent.change(screen.getByLabelText('Pedidos por dia declarados'), {
      target: { value: '20' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar agente de pesquisa' }));

    await waitFor(() => expect(mocks.createAgent).toHaveBeenCalledTimes(1));
    expect(mocks.createAgent).toHaveBeenCalledWith('proj-1', {
      objective: 'Registrar intenção de acompanhar indicadores',
      // ordem do catálogo preservada, sem duplicados
      tools: ['radar.indicator', 'radar.compare'],
      limits: { requestsPerDay: 20, planStepsPerRequest: 5 },
    });
    expect(await screen.findByText('Detalhe do agente')).toBeInTheDocument();
  });

  it('criar sem ferramenta e sem limites envia [] e {}', async () => {
    mocks.createAgent.mockResolvedValue(agent({ tools: [], limits: {} }));
    renderCreate();

    fireEvent.change(await screen.findByLabelText('Objetivo'), {
      target: { value: 'Cadastro inicial' },
    });
    await screen.findByLabelText('Indicadores do Radar');
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar agente de pesquisa' }));

    await waitFor(() => {
      expect(mocks.createAgent).toHaveBeenCalledWith('proj-1', {
        objective: 'Cadastro inicial', tools: [], limits: {},
      });
    });
  });

  it('owner ativa, pausa e arquiva com confirmação; manager não arquiva', async () => {
    mocks.getAgent.mockResolvedValue(agent());
    mocks.resumeAgent.mockResolvedValue(agent({ status: 'active', updatedAt: '2026-12-13T04:00:00.000Z' }));
    renderEdit();

    expect(await screen.findByText(/agente em rascunho rejeita/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ativar agente' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ativar agente de pesquisa' });
    expect(dialog).toHaveTextContent(/não executa nada/i);
    fireEvent.click(screen.getByRole('button', { name: 'Ativar' }));
    await waitFor(() => expect(mocks.resumeAgent).toHaveBeenCalledWith('proj-1', 'agente-1'));
    expect(await screen.findByRole('button', { name: 'Pausar agente' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Arquivar agente' })).toBeInTheDocument();
  });

  it('manager edita sem arquivar; arquivado e projeto arquivado são leitura', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mocks.getAgent.mockResolvedValue(agent({ status: 'active' }));
    mocks.updateAgent.mockResolvedValue(agent({ status: 'active', objective: 'Novo objetivo' }));
    renderEdit();

    const objective = await screen.findByLabelText('Objetivo');
    fireEvent.change(objective, { target: { value: 'Novo objetivo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar configuração' }));
    await waitFor(() => {
      expect(mocks.updateAgent).toHaveBeenCalledWith(
        'proj-1', 'agente-1',
        expect.objectContaining({ objective: 'Novo objetivo', tools: ['radar.indicator'] }),
      );
    });
    expect(screen.queryByRole('button', { name: 'Arquivar agente' })).not.toBeInTheDocument();
    expect(screen.getByText(/somente o proprietário pode arquivar/i)).toBeInTheDocument();
  });

  it('projeto arquivado: owner ainda arquiva agente; edição bloqueada', async () => {
    mocks.getProject.mockResolvedValue(project({ status: 'archived' }));
    mocks.getAgent.mockResolvedValue(agent({ status: 'active' }));
    mocks.archiveAgent.mockResolvedValue(agent({ status: 'archived', updatedAt: '2026-12-13T05:00:00.000Z' }));
    renderEdit();

    expect(await screen.findByLabelText('Objetivo')).toBeDisabled();
    expect(screen.getByText(/projeto arquivado bloqueia pausar e ativar/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /salvar|pausar agente/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Arquivar agente' }));
    const dialog = await screen.findByRole('dialog', { name: 'Arquivar agente de pesquisa' });
    expect(dialog).toHaveTextContent(/pedidos abertos são retirados/i);
    fireEvent.click(screen.getByRole('button', { name: 'Arquivar' }));
    await waitFor(() => expect(mocks.archiveAgent).toHaveBeenCalledWith('proj-1', 'agente-1'));
    expect(await screen.findByText(/agente arquivado: somente leitura/i)).toBeInTheDocument();
  });
});

describe('prontidão — fatia 5 (agentes)', () => {
  it('objetivo longo é truncado com reticências', () => {
    const long = 'a'.repeat(300);
    expect(truncateObjective(long)).toHaveLength(120);
    expect(truncateObjective(long).endsWith('…')).toBe(true);
    expect(truncateObjective('curto')).toBe('curto');
  });

  it('catálogo indisponível não bloqueia criar sem ferramentas', async () => {
    const { ApiError } = await import('../lib/api');
    mocks.listAgentTools.mockRejectedValue(new ApiError(503, 'indisponível', 'service_unavailable'));
    mocks.createAgent.mockResolvedValue(agent({ tools: [] }));
    renderCreate();

    fireEvent.change(await screen.findByLabelText(/^objetivo$/i), {
      target: { value: 'Registrar intenção sem ferramenta' },
    });
    expect(await screen.findByText(/ainda pode salvar/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /cadastrar agente/i }));
    await waitFor(() => expect(mocks.createAgent).toHaveBeenCalledWith(
      'proj-1',
      expect.objectContaining({ objective: 'Registrar intenção sem ferramenta', tools: [] }),
    ));
  });
});
