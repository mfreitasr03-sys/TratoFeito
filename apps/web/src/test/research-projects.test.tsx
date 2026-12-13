import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import type { ResearchProject } from '../lib/research';
import ResearchProjects, { ResearchProjectsPlaceholder } from '../pages/seller/ResearchProjects';

const { mockListProjects } = vi.hoisted(() => ({ mockListProjects: vi.fn() }));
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
    researchApi: { ...actual.researchApi, listProjects: mockListProjects },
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
  mockStore = { id: 'loja-1', name: 'Loja Teste', role: 'seller' };
});

describe('lista de projetos de pesquisa — fatia 0 somente leitura', () => {
  it('seller vê projetos, status e aviso honesto, sem ação de escrita', async () => {
    mockListProjects.mockResolvedValue(page([project()]));
    render(<ResearchProjects />);

    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    expect(screen.getByText('Ativo')).toBeInTheDocument();
    expect(screen.getByText(/nada é executado nesta etapa/i)).toBeInTheDocument();
    expect(screen.getByText(/Seu papel permite leitura nesta área/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /novo|criar|editar|arquivar|excluir/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(mockListProjects).toHaveBeenCalledWith({ page: 1, pageSize: 20 });
  });

  it('estado vazio explica o cadastro sem prometer execução', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mockListProjects.mockResolvedValue(page([]));
    render(<ResearchProjects />);

    expect(await screen.findByText('Nenhum projeto ainda')).toBeInTheDocument();
    expect(screen.getByText(/organiza alvos e configurações de pesquisa/i)).toBeInTheDocument();
    expect(screen.getByText(/Seu papel permite escrita nas telas seguintes/i)).toBeInTheDocument();
  });

  it('503 pré-A-HOM é estado próprio e permite tentar novamente', async () => {
    mockListProjects
      .mockRejectedValueOnce(new ApiError(503, 'credencial ausente', 'service_unavailable'))
      .mockResolvedValueOnce(page([project()]));
    render(<ResearchProjects />);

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
    render(<ResearchProjects />);

    expect(await screen.findByRole('heading', { name: 'Sem permissão' })).toBeInTheDocument();
    expect(screen.getByText('Você não tem permissão para esta ação nesta loja.')).toBeInTheDocument();
    expect(screen.queryByText(/outra loja/i)).not.toBeInTheDocument();
  });

  it('carregar mais acrescenta a próxima página sem duplicar', async () => {
    mockListProjects
      .mockResolvedValueOnce(page([project()], 2, 1))
      .mockResolvedValueOnce(page([project({ id: 'proj-2', name: 'Hatches usados' })], 2, 2));
    render(<ResearchProjects />);

    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Carregar mais' }));
    expect(await screen.findByRole('heading', { name: 'Hatches usados' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    expect(mockListProjects).toHaveBeenLastCalledWith({ page: 2, pageSize: 20 });
  });

  it('trocar de loja recarrega e não mistura projetos da loja anterior', async () => {
    mockListProjects
      .mockResolvedValueOnce(page([project()]))
      .mockResolvedValueOnce(page([
        project({ id: 'proj-2', storeId: 'loja-2', name: 'Projeto da outra loja' }),
      ]));
    const { rerender } = render(<ResearchProjects />);
    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();

    mockStore = { id: 'loja-2', name: 'Outra Loja', role: 'owner' };
    rerender(<ResearchProjects />);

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
