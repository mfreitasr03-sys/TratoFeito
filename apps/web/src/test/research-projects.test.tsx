import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import type { ResearchProject } from '../lib/research';
import ResearchProjects, { ResearchProjectsPlaceholder } from '../pages/seller/ResearchProjects';

const { mockListProjects, mockCreateProject } = vi.hoisted(() => ({
  mockListProjects: vi.fn(),
  mockCreateProject: vi.fn(),
}));
let mockStore: { id: string; name: string; role: 'seller' | 'manager' | 'owner' } = {
  id: 'loja-1',
  name: 'Loja Teste',
  role: 'seller',
};

vi.mock('../lib/session', () => ({
  useSession: () => ({ store: mockStore }),
}));

vi.mock('../lib/research', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/research')>();
  return {
    ...actual,
    researchApi: { ...actual.researchApi, listProjects: mockListProjects, createProject: mockCreateProject },
  };
});

function project(overrides: Partial<ResearchProject> = {}): ResearchProject {
  return {
    id: 'proj-1',
    storeId: 'loja-1',
    name: 'SUVs seminovos',
    description: 'Segmento cadastrado para configuração.',
    status: 'active',
    createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z',
    updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function page(items: ResearchProject[], total = items.length, currentPage = 1) {
  return { total, page: currentPage, pageSize: 20, items };
}

beforeEach(() => {
  mockListProjects.mockReset();
  mockCreateProject.mockReset();
  mockStore = { id: 'loja-1', name: 'Loja Teste', role: 'seller' };
});

describe('lista de projetos de pesquisa — fatia 1', () => {
  it('seller vê projetos, status e aviso honesto, sem ação de escrita', async () => {
    mockListProjects.mockResolvedValue(page([project()]));
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    expect(screen.getAllByText('Ativo').length).toBeGreaterThan(0);
    expect(screen.getByText(/nada é executado nesta etapa/i)).toBeInTheDocument();
    expect(screen.getByText(/Seu papel permite leitura nesta área/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /novo|criar|editar|arquivar|excluir/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'SUVs seminovos' }))
      .toHaveAttribute('href', '/lojista/projetos/proj-1');
    expect(mockListProjects).toHaveBeenCalledWith({ page: 1, pageSize: 20, status: undefined });
  });

  it('estado vazio explica o cadastro sem prometer execução', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mockListProjects.mockResolvedValue(page([]));
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    expect(await screen.findByText('Nenhum projeto ainda')).toBeInTheDocument();
    expect(screen.getByText(/organiza alvos e configurações de pesquisa/i)).toBeInTheDocument();
    expect(screen.getByText(/Seu papel permite cadastrar e editar projetos/i)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Novo projeto' }).length).toBeGreaterThan(0);
  });

  it('503 pré-A-HOM é estado próprio e permite tentar novamente', async () => {
    mockListProjects
      .mockRejectedValueOnce(new ApiError(503, 'credencial ausente', 'service_unavailable'))
      .mockResolvedValueOnce(page([project()]));
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'Projetos de pesquisa indisponíveis' }))
      .toBeInTheDocument();
    expect(screen.getByText('Projetos de pesquisa indisponíveis neste ambiente no momento.'))
      .toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tentar novamente' }));
    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    expect(mockListProjects).toHaveBeenCalledTimes(2);
  });

  it('403 mostra permissão genérica sem vazar existência', async () => {
    mockListProjects.mockRejectedValue(
      new ApiError(403, 'projeto pertence a outra loja', 'forbidden'),
    );
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'Sem permissão' })).toBeInTheDocument();
    expect(screen.getByText('Você não tem permissão para esta ação nesta loja.')).toBeInTheDocument();
    expect(screen.queryByText(/outra loja/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tentar novamente' })).not.toBeInTheDocument();
  });

  it('filtro por status recarrega a lista no status escolhido', async () => {
    mockListProjects.mockResolvedValue(page([project()]));
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);
    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Arquivado' }));
    await waitFor(() => {
      expect(mockListProjects).toHaveBeenLastCalledWith({ page: 1, pageSize: 20, status: 'archived' });
    });
  });

  it('manager cria projeto pelo modal e vai ao detalhe', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mockListProjects.mockResolvedValue(page([]));
    mockCreateProject.mockResolvedValue(project({ id: 'proj-novo', name: 'Hatches', status: 'draft' }));
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    fireEvent.click((await screen.findAllByRole('button', { name: 'Novo projeto' }))[0]);
    const dialog = await screen.findByRole('dialog', { name: 'Novo projeto de pesquisa' });
    fireEvent.change(dialog.querySelector('input')!, { target: { value: 'Hatches' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar projeto' }));

    await waitFor(() => {
      expect(mockCreateProject).toHaveBeenCalledWith({ name: 'Hatches', description: null });
    });
  });

  it('carregar mais acrescenta a próxima página sem duplicar', async () => {
    mockListProjects
      .mockResolvedValueOnce(page([project()], 2, 1))
      .mockResolvedValueOnce(page([project({ id: 'proj-2', name: 'Hatches usados' })], 2, 2));
    render(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Carregar mais' }));
    expect(await screen.findByRole('heading', { name: 'Hatches usados' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    expect(mockListProjects).toHaveBeenLastCalledWith({ page: 2, pageSize: 20, status: undefined });
  });

  it('trocar de loja recarrega e não mistura projetos da loja anterior', async () => {
    mockListProjects
      .mockResolvedValueOnce(page([project()]))
      .mockResolvedValueOnce(page([
        project({ id: 'proj-2', storeId: 'loja-2', name: 'Projeto da outra loja' }),
      ]));
    const { rerender } = render(<MemoryRouter><ResearchProjects /></MemoryRouter>);
    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();

    mockStore = { id: 'loja-2', name: 'Outra Loja', role: 'owner' };
    rerender(<MemoryRouter><ResearchProjects /></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'Projeto da outra loja' })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: 'SUVs seminovos' })).not.toBeInTheDocument();
    });
    expect(mockListProjects).toHaveBeenCalledTimes(2);
  });

  it('rota filha reservada volta à lista sem prometer tela ou execução', () => {
    render(
      <MemoryRouter>
        <ResearchProjectsPlaceholder />
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Esta parte ainda não está disponível' }))
      .toBeInTheDocument();
    expect(screen.getByText(/sem execução nesta etapa/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Voltar para a lista' }))
      .toHaveAttribute('href', '/lojista/projetos');
  });
});
