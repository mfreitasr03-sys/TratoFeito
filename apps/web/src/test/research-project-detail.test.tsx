import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import type { ResearchProject } from '../lib/research';
import ResearchProjectDetail from '../pages/seller/ResearchProjectDetail';

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  updateProject: vi.fn(),
  archiveProject: vi.fn(),
  deleteProject: vi.fn(),
}));
let mockStore: { id: string; name: string; role: 'seller' | 'manager' | 'owner' } = {
  id: 'loja-1',
  name: 'Loja Teste',
  role: 'owner',
};

vi.mock('../lib/session', () => ({
  useSession: () => ({ store: mockStore }),
}));

vi.mock('../lib/research', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/research')>();
  return { ...actual, researchApi: { ...actual.researchApi, ...mocks } };
});

function project(overrides: Partial<ResearchProject> = {}): ResearchProject {
  return {
    id: 'proj-1',
    storeId: 'loja-1',
    name: 'SUVs seminovos',
    description: 'Segmento cadastrado.',
    status: 'draft',
    createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z',
    updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1']}>
      <Routes>
        <Route path="/lojista/projetos/:projectId" element={<ResearchProjectDetail />} />
        <Route path="/lojista/projetos" element={<p>Lista de projetos</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mockStore = { id: 'loja-1', name: 'Loja Teste', role: 'owner' };
});

describe('detalhe do projeto de pesquisa — fatia 1', () => {
  it('seller lê sem nenhuma ação de escrita', async () => {
    mockStore = { ...mockStore, role: 'seller' };
    mocks.getProject.mockResolvedValue(project());
    renderDetail();

    expect(await screen.findByRole('heading', { name: 'SUVs seminovos' })).toBeInTheDocument();
    expect(screen.getByText('Rascunho')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /ativar|pausar|arquivar|excluir|salvar/i }))
      .not.toBeInTheDocument();
  });

  it('manager edita e ativa com confirmação, sem arquivar/excluir', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mocks.getProject.mockResolvedValue(project());
    mocks.updateProject
      .mockResolvedValueOnce(project({ name: 'SUVs e crossovers' }))
      .mockResolvedValueOnce(project({ name: 'SUVs e crossovers', status: 'active' }));
    renderDetail();

    const nameInput = await screen.findByDisplayValue('SUVs seminovos');
    fireEvent.change(nameInput, { target: { value: 'SUVs e crossovers' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar alterações' }));
    await waitFor(() => {
      expect(mocks.updateProject).toHaveBeenCalledWith('proj-1', {
        name: 'SUVs e crossovers',
        description: 'Segmento cadastrado.',
      });
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Ativar projeto' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ativar projeto' });
    expect(dialog).toHaveTextContent(/aceita o registro de pedidos manuais novos/i);
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar' }));
    await waitFor(() => {
      expect(mocks.updateProject).toHaveBeenLastCalledWith('proj-1', { status: 'active' });
    });
    expect(await screen.findByText('Ativo')).toBeInTheDocument();
    expect(screen.getByText(/Somente o proprietário pode arquivar ou excluir/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /arquivar projeto|excluir projeto/i }))
      .not.toBeInTheDocument();
  });

  it('owner arquiva com confirmação forte e a tela vira somente leitura', async () => {
    mocks.getProject.mockResolvedValue(project({ status: 'active' }));
    mocks.archiveProject.mockResolvedValue(project({ status: 'archived' }));
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Arquivar projeto' }));
    const dialog = await screen.findByRole('dialog', { name: 'Arquivar projeto' });
    expect(dialog).toHaveTextContent(/terminal/i);
    expect(dialog).toHaveTextContent(/pedidos abertos são retirados/i);
    fireEvent.click(screen.getByRole('button', { name: 'Arquivar' }));

    await waitFor(() => expect(mocks.archiveProject).toHaveBeenCalledWith('proj-1'));
    expect(await screen.findByText('Arquivado')).toBeInTheDocument();
    expect(screen.getByText(/somente leitura/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /salvar|pausar|arquivar projeto/i }))
      .not.toBeInTheDocument();
  });

  it('excluir com dependentes (409) explica e orienta arquivar', async () => {
    mocks.getProject.mockResolvedValue(project());
    mocks.deleteProject.mockRejectedValue(
      new ApiError(409, 'Projeto com dependentes não pode ser excluído', 'conflict'),
    );
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Excluir projeto vazio' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Excluir' }));

    expect(await screen.findByText(/tem alvos, agentes, pedidos ou anotações/i)).toBeInTheDocument();
    expect(screen.getByText(/Arquive o projeto/i)).toBeInTheDocument();
  });

  it('excluir projeto vazio volta para a lista', async () => {
    mocks.getProject.mockResolvedValue(project());
    mocks.deleteProject.mockResolvedValue(undefined);
    renderDetail();

    fireEvent.click(await screen.findByRole('button', { name: 'Excluir projeto vazio' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Excluir' }));

    expect(await screen.findByText('Lista de projetos')).toBeInTheDocument();
  });

  it('404 é genérico, sem vazar existência e sem tentar novamente', async () => {
    mocks.getProject.mockRejectedValue(
      new ApiError(404, 'projeto de outra loja', 'not_found'),
    );
    renderDetail();

    expect(await screen.findByRole('heading', { name: 'Não encontrado' })).toBeInTheDocument();
    expect(screen.queryByText(/outra loja/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tentar novamente' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Voltar para a lista' })).toBeInTheDocument();
  });
});
