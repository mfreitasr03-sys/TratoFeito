import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import type { ResearchProject, ResearchTarget } from '../lib/research';
import {
  ResearchTargetFormPage,
  ResearchTargets,
  canonicalKey,
  parsePriceToCents,
  targetSummary,
} from '../pages/seller/ResearchTargets';

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  listTargets: vi.fn(),
  createTarget: vi.fn(),
  getTarget: vi.fn(),
  updateTarget: vi.fn(),
  deleteTarget: vi.fn(),
  catalog: vi.fn(),
}));
let mockStore: { id: string; name: string; role: 'seller' | 'manager' | 'owner' } = {
  id: 'loja-1',
  name: 'Loja Teste',
  role: 'owner',
};

vi.mock('../lib/session', () => ({
  useSession: () => ({ store: mockStore }),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return { ...actual, api: mocks.catalog };
});

vi.mock('../lib/research', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/research')>();
  return { ...actual, researchApi: { ...actual.researchApi, ...mocks } };
});

function project(overrides: Partial<ResearchProject> = {}): ResearchProject {
  return {
    id: 'proj-1',
    storeId: 'loja-1',
    name: 'SUVs seminovos',
    description: null,
    status: 'active',
    createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z',
    updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function target(overrides: Partial<ResearchTarget> = {}): ResearchTarget {
  return {
    id: 'alvo-1',
    storeId: 'loja-1',
    projectId: 'proj-1',
    name: 'SUVs flex SP',
    category: 'car',
    brandKey: 'volkswagen',
    modelKey: 't-cross',
    brand: 'Volkswagen',
    model: 'T-Cross',
    versionKey: null,
    modelYearMin: 2020,
    modelYearMax: 2024,
    priceMinCents: 5_000_000,
    priceMaxCents: 9_000_000,
    mileageMin: null,
    mileageMax: 80_000,
    fuel: 'flex',
    transmission: 'automatic',
    state: 'SP',
    city: 'são paulo',
    sellerType: 'dealer',
    features: ['couro', 'teto-solar'],
    enabled: true,
    extra: {},
    createdBy: 'user-1',
    createdAt: '2026-12-13T03:00:00.000Z',
    updatedAt: '2026-12-13T03:30:00.000Z',
    ...overrides,
  };
}

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1/alvos']}>
      <Routes>
        <Route path="/lojista/projetos/:projectId/alvos" element={<ResearchTargets />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderCreate() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1/alvos/novo']}>
      <Routes>
        <Route
          path="/lojista/projetos/:projectId/alvos/novo"
          element={<ResearchTargetFormPage mode="create" />}
        />
        <Route path="/lojista/projetos/:projectId/alvos/:targetId" element={<p>Detalhe do alvo</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderEdit() {
  return render(
    <MemoryRouter initialEntries={['/lojista/projetos/proj-1/alvos/alvo-1']}>
      <Routes>
        <Route
          path="/lojista/projetos/:projectId/alvos/:targetId"
          element={<ResearchTargetFormPage mode="edit" />}
        />
        <Route path="/lojista/projetos/:projectId/alvos" element={<p>Lista de alvos</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mockStore = { id: 'loja-1', name: 'Loja Teste', role: 'owner' };
  mocks.getProject.mockResolvedValue(project());
  mocks.catalog.mockResolvedValue({
    brands: [{
      brand: 'Volkswagen',
      brandKey: 'volkswagen',
      category: 'car',
      models: [{ model: 'T-Cross', modelKey: 't-cross', listings: 10 }],
    }],
  });
});

describe('alvos do projeto — fatia 2', () => {
  it('canonicalização preserva acento e preço vira centavos', () => {
    expect(canonicalKey('  São Paulo ')).toBe('são paulo');
    expect(canonicalKey('Sao Paulo')).toBe('sao paulo');
    expect(parsePriceToCents('50.000,50')).toBe(5_000_050);
    expect(parsePriceToCents('')).toBeNull();
    expect(parsePriceToCents('abc')).toBeUndefined();
    expect(targetSummary(target()).join(' ')).toContain('são paulo/SP');
  });

  it('lista com resumo, filtro enabled e seller sem escrita', async () => {
    mockStore = { ...mockStore, role: 'seller' };
    mocks.listTargets.mockResolvedValue({ total: 1, page: 1, pageSize: 20, items: [target()] });
    renderList();

    expect(await screen.findByRole('link', { name: 'SUVs flex SP' })).toBeInTheDocument();
    expect(screen.getByText(/Volkswagen T-Cross/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /novo alvo/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Inativos' }));
    await waitFor(() => {
      expect(mocks.listTargets).toHaveBeenLastCalledWith('proj-1', { page: 1, enabled: false });
    });
  });

  it('manager cria pelo catálogo com faixas, cidade acentuada e features', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mocks.createTarget.mockResolvedValue(target());
    renderCreate();

    fireEvent.change(await screen.findByPlaceholderText(/SUVs flex até 90 mil/i), {
      target: { value: 'SUVs flex SP' },
    });
    fireEvent.change(await screen.findByLabelText(/^marca$/i), {
      target: { value: 'volkswagen' },
    });
    fireEvent.change(screen.getByLabelText(/^modelo$/i), { target: { value: 't-cross' } });
    fireEvent.change(screen.getByLabelText(/ano mínimo/i), { target: { value: '2024' } });
    fireEvent.change(screen.getByLabelText(/ano máximo/i), { target: { value: '2020' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar alvo' }));
    expect(await screen.findByText(/ano mínimo maior que o máximo/i)).toBeInTheDocument();
    expect(mocks.createTarget).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/ano máximo/i), { target: { value: '2026' } });
    fireEvent.change(screen.getByLabelText(/preço máximo/i), { target: { value: '90.000' } });
    fireEvent.change(screen.getByLabelText(/cidade/i), { target: { value: 'São Paulo' } });
    fireEvent.change(screen.getByLabelText(/novo item/i), { target: { value: 'Teto-Solar' } });
    fireEvent.click(screen.getByRole('button', { name: 'Adicionar' }));
    expect(await screen.findByText('teto-solar')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar alvo' }));
    await waitFor(() => expect(mocks.createTarget).toHaveBeenCalledTimes(1));
    expect(mocks.createTarget).toHaveBeenCalledWith('proj-1', expect.objectContaining({
      name: 'SUVs flex SP',
      category: 'car',
      brandKey: 'volkswagen',
      modelKey: 't-cross',
      modelYearMin: 2024,
      modelYearMax: 2026,
      priceMaxCents: 9_000_000,
      city: 'são paulo',
      features: ['teto-solar'],
      enabled: true,
    }));
    expect(await screen.findByText('Detalhe do alvo')).toBeInTheDocument();
  });

  it('marca fora do catálogo usa texto livre canonicalizado (I3)', async () => {
    mocks.createTarget.mockResolvedValue(target());
    renderCreate();

    fireEvent.click(await screen.findByRole('button', { name: /não está no catálogo/i }));
    fireEvent.change(screen.getByPlaceholderText(/SUVs flex até 90 mil/i), { target: { value: 'Raro' } });
    fireEvent.change(screen.getByLabelText(/^marca$/i), { target: { value: '  Marca Rara ' } });
    fireEvent.change(screen.getByLabelText(/^modelo$/i), { target: { value: 'Modelo X' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar alvo' }));

    await waitFor(() => {
      expect(mocks.createTarget).toHaveBeenCalledWith('proj-1', expect.objectContaining({
        brandKey: 'marca rara',
        modelKey: 'modelo x',
      }));
    });
  });

  it('duplicidade 409 vira mensagem própria sem identidade interna', async () => {
    mocks.createTarget.mockRejectedValue(
      new ApiError(409, 'Já existe alvo com a mesma identidade lógica neste projeto', 'conflict'),
    );
    renderCreate();

    fireEvent.click(await screen.findByRole('button', { name: /não está no catálogo/i }));
    fireEvent.change(screen.getByPlaceholderText(/SUVs flex até 90 mil/i), { target: { value: 'Duplicado' } });
    fireEvent.change(screen.getByLabelText(/^marca$/i), { target: { value: 'volkswagen' } });
    fireEvent.change(screen.getByLabelText(/^modelo$/i), { target: { value: 't-cross' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cadastrar alvo' }));

    expect(await screen.findByText(/já existe um alvo com esses mesmos filtros/i)).toBeInTheDocument();
    expect(screen.queryByText(/identidade lógica|fingerprint/i)).not.toBeInTheDocument();
  });

  it('owner edita e exclui; manager não exclui; arquivado é leitura', async () => {
    mocks.getTarget.mockResolvedValue(target());
    mocks.updateTarget.mockResolvedValue(target({ name: 'SUVs flex capital' }));
    mocks.deleteTarget.mockResolvedValue(undefined);
    renderEdit();

    const nameInput = await screen.findByDisplayValue('SUVs flex SP');
    fireEvent.change(nameInput, { target: { value: 'SUVs flex capital' } });
    fireEvent.click(screen.getByRole('button', { name: 'Salvar alterações' }));
    await waitFor(() => {
      expect(mocks.updateTarget).toHaveBeenCalledWith(
        'proj-1',
        'alvo-1',
        expect.objectContaining({ name: 'SUVs flex capital', city: 'são paulo' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Excluir alvo' }));
    const dialog = await screen.findByRole('dialog', { name: 'Excluir alvo' });
    expect(dialog).toHaveTextContent(/pedidos já registrados não mudam/i);
    fireEvent.click(screen.getByRole('button', { name: 'Excluir' }));
    await waitFor(() => expect(mocks.deleteTarget).toHaveBeenCalledWith('proj-1', 'alvo-1'));
    expect(await screen.findByText('Lista de alvos')).toBeInTheDocument();
  });

  it('manager lê o formulário sem excluir; projeto arquivado bloqueia escrita', async () => {
    mockStore = { ...mockStore, role: 'manager' };
    mocks.getProject.mockResolvedValue(project({ status: 'archived' }));
    mocks.getTarget.mockResolvedValue(target());
    renderEdit();

    expect(await screen.findByDisplayValue('SUVs flex SP')).toBeDisabled();
    expect(screen.getByText(/projeto arquivado: alvo somente para leitura/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /salvar|excluir alvo/i })).not.toBeInTheDocument();
    expect(screen.getByText(/exclusão de alvos está indisponível/i)).toBeInTheDocument();
  });
});

describe('prontidão — fatia 5 (alvos)', () => {
  it('preço pt-BR estrito com teto; ambíguo é recusado', () => {
    expect(parsePriceToCents('50000')).toBe(5_000_000);
    expect(parsePriceToCents('50.000')).toBe(5_000_000);
    expect(parsePriceToCents('50.000,5')).toBe(5_000_050);
    expect(parsePriceToCents('50,000')).toBeUndefined();
    expect(parsePriceToCents('50.5')).toBeUndefined();
    expect(parsePriceToCents('999.999.999')).toBeUndefined();
  });

  it('categoria nula não é resumida como carro', () => {
    expect(targetSummary(target({ category: null })).join(' ')).not.toContain('Carro');
  });
});
