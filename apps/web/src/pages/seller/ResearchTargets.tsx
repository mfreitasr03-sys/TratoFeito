import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Badge, Empty, Field, Modal, Spinner, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { brl, centsToReais, dateTime, km, reaisToCents } from '../../lib/format';
import {
  RESEARCH_PROJECT_STATUS_LABEL,
  canAdminResearch,
  canWriteResearch,
  researchApi,
  researchErrorPresentation,
  type CreateResearchTargetInput,
  type ResearchErrorPresentation,
  type ResearchProject,
  type ResearchTarget,
} from '../../lib/research';
import { useSession } from '../../lib/session';
import { UFS } from './radar-common';
import { ResearchProjectGate as ProjectGate, useResearchProject as useProject } from './ResearchShared';

const NAME_MAX = 120;
const KEY_MAX = 120;
const FEATURES_MAX = 50;
const TARGETS_MAX = 100;
const FEATURE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export const FUEL_LABEL: Record<NonNullable<ResearchTarget['fuel']>, string> = {
  gasoline: 'Gasolina',
  ethanol: 'Etanol',
  flex: 'Flex',
  diesel: 'Diesel',
  electric: 'Elétrico',
  hybrid: 'Híbrido',
};
export const TRANSMISSION_LABEL: Record<NonNullable<ResearchTarget['transmission']>, string> = {
  manual: 'Manual',
  automatic: 'Automático',
  cvt: 'CVT',
  automated: 'Automatizado',
};
export const SELLER_TYPE_LABEL: Record<NonNullable<ResearchTarget['sellerType']>, string> = {
  dealer: 'Loja',
  private: 'Particular',
  unknown: 'Não informado',
};

/** Canonicalização exibida: trim + minúsculas, acentos preservados (contrato §6). */
export const canonicalKey = (value: string) => value.trim().toLowerCase();

/** Teto de sanidade do cliente: R$ 100 milhões (servidor aceita mais). */
export const PRICE_MAX_CENTS = 10_000_000_000;

/**
 * Preço em formato pt-BR estrito (fatia 5): inteiro (50000), milhar agrupado
 * (50.000) e centavos com vírgula de 1–2 dígitos (50.000,50). Formatos
 * ambíguos como "50,000" ou "50.5" são recusados em vez de reinterpretados.
 */
export function parsePriceToCents(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  if (!/^(\d{1,3}(\.\d{3})+|\d+)(,\d{1,2})?$/.test(text)) return undefined;
  const cents = reaisToCents(text);
  return Number.isFinite(cents) && cents >= 0 && cents <= PRICE_MAX_CENTS ? cents : undefined;
}

/** Resumo legível só com filtros preenchidos; nenhum número inventado. */
export function targetSummary(target: ResearchTarget): string[] {
  const parts: string[] = [];
  // Categoria nula (dado legado) é omitida, nunca assumida como carro.
  if (target.category) parts.push(target.category === 'motorcycle' ? 'Moto' : 'Carro');
  parts.push([target.brand ?? target.brandKey, target.model ?? target.modelKey].join(' '));
  if (target.versionKey) parts.push(target.versionKey);
  if (target.modelYearMin != null || target.modelYearMax != null) {
    parts.push(`Ano ${target.modelYearMin ?? '…'}–${target.modelYearMax ?? '…'}`);
  }
  if (target.priceMinCents != null || target.priceMaxCents != null) {
    parts.push(`${target.priceMinCents != null ? brl(target.priceMinCents) : '…'}–${target.priceMaxCents != null ? brl(target.priceMaxCents) : '…'}`);
  }
  if (target.mileageMin != null || target.mileageMax != null) {
    parts.push(`${target.mileageMin != null ? km(target.mileageMin) : '…'}–${target.mileageMax != null ? km(target.mileageMax) : '…'}`);
  }
  if (target.fuel) parts.push(FUEL_LABEL[target.fuel]);
  if (target.transmission) parts.push(TRANSMISSION_LABEL[target.transmission]);
  if (target.state || target.city) parts.push([target.city, target.state].filter(Boolean).join('/'));
  if (target.sellerType) parts.push(`Vendedor: ${SELLER_TYPE_LABEL[target.sellerType]}`);
  if (target.features.length) parts.push(`Itens: ${target.features.join(', ')}`);
  return parts;
}

type EnabledFilter = 'all' | 'enabled' | 'disabled';
const ENABLED_FILTERS: { value: EnabledFilter; label: string }[] = [
  { value: 'all', label: 'Todos' },
  { value: 'enabled', label: 'Ativos' },
  { value: 'disabled', label: 'Inativos' },
];

/**
 * Fatia 2 da interface B1: alvos do projeto. Cadastro de filtros somente;
 * nenhum alvo executa, monitora ou produz resultado nesta etapa.
 */
export function ResearchTargets() {
  const { projectId = '' } = useParams();
  const { store } = useSession();
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const [items, setItems] = useState<ResearchTarget[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<EnabledFilter>('all');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const sequence = useRef(0);
  const storeId = store?.id;
  const canWrite = canWriteResearch(store?.role) && project?.status !== 'archived';

  const load = useCallback(async (nextPage: number, append: boolean, nextFilter: EnabledFilter) => {
    if (!storeId || !projectId) return;
    const id = ++sequence.current;
    if (append) setLoadingMore(true); else setLoading(true);
    try {
      const data = await researchApi.listTargets(projectId, {
        page: nextPage,
        enabled: nextFilter === 'all' ? undefined : nextFilter === 'enabled',
      });
      if (id !== sequence.current) return;
      setItems((current) => {
        if (!append) return data.items;
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...data.items.filter((item) => !seen.has(item.id))];
      });
      setTotal(data.total);
      setPage(data.page);
      setError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      if (!append) setItems([]);
      setError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [storeId, projectId]);

  useEffect(() => {
    setItems([]);
    setTotal(0);
    setPage(1);
    setError(null);
    void load(1, false, filter);
  }, [load, filter]);

  const hasMore = items.length < total;

  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small">
        <Link to={`/lojista/projetos/${projectId}`}>← Projeto</Link>
      </p>
      <ProjectGate project={project} error={projectError} loading={projectLoading} onRetry={() => void loadProject()}>
        {(current) => (
          <>
            <div className="page-head" style={{ marginBottom: 0 }}>
              <div>
                <h1>Alvos de {current.name}</h1>
                <p className="muted">
                  {RESEARCH_PROJECT_STATUS_LABEL[current.status]} · {total}{' '}
                  {filter === 'all'
                    ? (total === 1 ? 'alvo cadastrado' : 'alvos cadastrados')
                    : (total === 1 ? 'alvo neste estado' : 'alvos neste estado')}
                  {filter !== 'all' ? ` (máximo de ${TARGETS_MAX} por projeto)` : ''}
                </p>
              </div>
              {canWrite && (
                <Link to={`/lojista/projetos/${projectId}/alvos/novo`} className="btn btn-primary">
                  Novo alvo
                </Link>
              )}
            </div>
            <div className="alert info" role="note">
              {current.status === 'archived'
                ? 'Projeto arquivado: alvos somente para leitura.'
                : 'Alvo é cadastro de filtros do segmento. Nada é executado ou monitorado nesta etapa.'}
            </div>
            {filter === 'all' && total >= TARGETS_MAX && (
              <div className="alert" role="note">
                Este projeto atingiu o máximo de {TARGETS_MAX} alvos. Para cadastrar outro, exclua um alvo existente.
              </div>
            )}
            <div className="row s-research-filter" style={{ gap: 8, flexWrap: 'wrap' }} role="group" aria-label="Filtrar alvos por estado">
              {ENABLED_FILTERS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`chip ${filter === option.value ? 'chip-on' : ''}`}
                  aria-pressed={filter === option.value}
                  onClick={() => setFilter(option.value)}
                >
                  {option.label}
                </button>
              ))}
              {loading && <Spinner />}
            </div>

            {loading && !items.length && (
              <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando alvos">
                <span className="sr" role="status">Carregando alvos…</span>
              </div>
            )}
            {error && !items.length && !loading && (
              <section className="card" aria-label={error.title}>
                <Empty
                  icon={error.kind === 'unavailable' ? 'info' : 'alert'}
                  title={error.title}
                  text={error.message}
                  action={error.retryable ? (
                    <button type="button" className="btn" onClick={() => void load(1, false, filter)}>
                      Tentar novamente
                    </button>
                  ) : undefined}
                />
              </section>
            )}
            {error && items.length > 0 && (
              <div className="alert" role="alert"><strong>{error.title}.</strong> {error.message}</div>
            )}
            {!loading && !error && !items.length && (
              <section className="card">
                <Empty
                  icon="search"
                  title={filter === 'all' ? 'Nenhum alvo ainda' : 'Nenhum alvo neste estado'}
                  text="Um alvo cadastra os filtros de um segmento dentro do projeto."
                  action={canWrite && filter === 'all' ? (
                    <Link to={`/lojista/projetos/${projectId}/alvos/novo`} className="btn btn-primary">
                      Cadastrar primeiro alvo
                    </Link>
                  ) : undefined}
                />
              </section>
            )}
            {items.length > 0 && (
              <ul className="s-research-list">
                {items.map((target) => (
                  <li key={target.id} className="card s-research-card">
                    <div className="row" style={{ justifyContent: 'space-between', gap: 10 }}>
                      <h2 style={{ overflowWrap: 'anywhere' }}>
                        <Link to={`/lojista/projetos/${projectId}/alvos/${target.id}`}>{target.name}</Link>
                      </h2>
                      <Badge tone={target.enabled ? 'green' : 'gray'}>
                        {target.enabled ? 'Ativo' : 'Inativo'}
                      </Badge>
                    </div>
                    <p className="muted">{targetSummary(target).join(' · ')}</p>
                    <p className="small faint s-research-meta">
                      Atualizado em {dateTime(target.updatedAt)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {hasMore && (
              <div className="s-research-load-more">
                <button
                  type="button"
                  className="btn"
                  disabled={loadingMore}
                  onClick={() => void load(page + 1, true, filter)}
                >
                  {loadingMore ? 'Carregando…' : 'Carregar mais'}
                </button>
              </div>
            )}
          </>
        )}
      </ProjectGate>
    </div>
  );
}

interface CatalogBrand {
  brand: string;
  brandKey: string;
  category: 'car' | 'motorcycle';
  models: { model: string; modelKey: string; listings: number }[];
}

interface TargetFormState {
  name: string;
  category: 'car' | 'motorcycle' | '';
  brandKey: string;
  modelKey: string;
  versionKey: string;
  modelYearMin: string;
  modelYearMax: string;
  priceMin: string;
  priceMax: string;
  mileageMin: string;
  mileageMax: string;
  fuel: string;
  transmission: string;
  state: string;
  city: string;
  sellerType: string;
  features: string[];
  enabled: boolean;
}

function formFromTarget(target?: ResearchTarget): TargetFormState {
  return {
    name: target?.name ?? '',
    // Categoria nula legada não vira "carro": exige escolha explícita.
    category: target ? (target.category ?? '') : 'car',
    brandKey: target?.brandKey ?? '',
    modelKey: target?.modelKey ?? '',
    versionKey: target?.versionKey ?? '',
    modelYearMin: target?.modelYearMin?.toString() ?? '',
    modelYearMax: target?.modelYearMax?.toString() ?? '',
    priceMin: centsToReais(target?.priceMinCents),
    priceMax: centsToReais(target?.priceMaxCents),
    mileageMin: target?.mileageMin?.toString() ?? '',
    mileageMax: target?.mileageMax?.toString() ?? '',
    fuel: target?.fuel ?? '',
    transmission: target?.transmission ?? '',
    state: target?.state ?? '',
    city: target?.city ?? '',
    sellerType: target?.sellerType ?? '',
    features: target?.features ?? [],
    enabled: target?.enabled ?? true,
  };
}

function intOrNull(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) return undefined;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function ResearchTargetFormPage({ mode }: { mode: 'create' | 'edit' }) {
  const { projectId = '', targetId = '' } = useParams();
  const { store } = useSession();
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const [target, setTarget] = useState<ResearchTarget | null>(null);
  const [targetError, setTargetError] = useState<ResearchErrorPresentation | null>(null);
  const [targetLoading, setTargetLoading] = useState(mode === 'edit');
  const sequence = useRef(0);
  const storeId = store?.id;

  const loadTarget = useCallback(async () => {
    if (mode !== 'edit' || !storeId || !projectId || !targetId) return;
    const id = ++sequence.current;
    setTargetLoading(true);
    try {
      const data = await researchApi.getTarget(projectId, targetId);
      if (id !== sequence.current) return;
      setTarget(data);
      setTargetError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setTarget(null);
      setTargetError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) setTargetLoading(false);
    }
  }, [mode, storeId, projectId, targetId]);

  useEffect(() => {
    setTarget(null);
    setTargetError(null);
    void loadTarget();
  }, [loadTarget]);

  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small">
        <Link to={`/lojista/projetos/${projectId}/alvos`}>← Alvos do projeto</Link>
      </p>
      <ProjectGate project={project} error={projectError} loading={projectLoading} onRetry={() => void loadProject()}>
        {(current) => {
          if (mode === 'edit' && targetLoading && !target) {
            return (
              <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando alvo">
                <span className="sr" role="status">Carregando alvo…</span>
              </div>
            );
          }
          if (mode === 'edit' && targetError && !target) {
            return (
              <section className="card" aria-label={targetError.title}>
                <Empty
                  icon={targetError.kind === 'unavailable' ? 'info' : 'alert'}
                  title={targetError.title}
                  text={targetError.message}
                  action={targetError.retryable ? (
                    <button type="button" className="btn" onClick={() => void loadTarget()}>
                      Tentar novamente
                    </button>
                  ) : (
                    <Link to={`/lojista/projetos/${projectId}/alvos`} className="btn">Voltar para os alvos</Link>
                  )}
                />
              </section>
            );
          }
          if (mode === 'edit' && !target) return null;
          return (
            <TargetForm
              key={target ? `${target.id}:${target.updatedAt}` : 'new'}
              project={current}
              target={target ?? undefined}
              onSaved={setTarget}
            />
          );
        }}
      </ProjectGate>
    </div>
  );
}

function TargetForm({
  project,
  target,
  onSaved,
}: {
  project: ResearchProject;
  target?: ResearchTarget;
  onSaved: (target: ResearchTarget) => void;
}) {
  const { store } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const [form, setForm] = useState<TargetFormState>(() => formFromTarget(target));
  const [freeBrandModel, setFreeBrandModel] = useState(false);
  const [catalog, setCatalog] = useState<CatalogBrand[] | null>(null);
  const [catalogError, setCatalogError] = useState(false);
  const [featureInput, setFeatureInput] = useState('');
  const [sending, setSending] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [touched, setTouched] = useState(false);
  const canWrite = canWriteResearch(store?.role) && project.status !== 'archived';
  const canAdmin = canAdminResearch(store?.role) && project.status !== 'archived';
  const readOnly = !canWrite;

  useEffect(() => {
    let alive = true;
    api<{ brands: CatalogBrand[] }>('/radar/catalog')
      .then((data) => { if (alive) setCatalog(data.brands ?? []); })
      .catch(() => { if (alive) { setCatalog([]); setCatalogError(true); } });
    return () => { alive = false; };
  }, []);

  const brands = (catalog ?? []).filter((brand) => brand.category === form.category);
  const chosenBrand = brands.find((brand) => brand.brandKey === canonicalKey(form.brandKey));
  const inCatalog = !!chosenBrand?.models.some((model) => model.modelKey === canonicalKey(form.modelKey));
  const showFree = freeBrandModel || catalogError || (catalog !== null && !!target && !inCatalog && !!form.brandKey);

  const set = <K extends keyof TargetFormState>(key: K, value: TargetFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    // Erro de campo do servidor limpa ao editar o campo (follow-up fatia 1),
    // incluindo o nome do contrato (priceMinCents) para o campo da tela.
    const aliases: Record<string, string> = { priceMin: 'priceMinCents', priceMax: 'priceMaxCents' };
    setError((current) => {
      if (!current) return current;
      const keys = [key as string, aliases[key as string]].filter(
        (item): item is string => !!item && item in current.fieldErrors,
      );
      if (!keys.length) return current;
      const fieldErrors = { ...current.fieldErrors };
      keys.forEach((item) => delete fieldErrors[item]);
      return { ...current, fieldErrors };
    });
  };

  const serverError = (field: string) =>
    error?.fieldErrors[field]?.[0]
    ?? (field === 'priceMin' ? error?.fieldErrors.priceMinCents?.[0] : undefined)
    ?? (field === 'priceMax' ? error?.fieldErrors.priceMaxCents?.[0] : undefined);
  const yearMin = intOrNull(form.modelYearMin);
  const yearMax = intOrNull(form.modelYearMax);
  const priceMin = parsePriceToCents(form.priceMin);
  const priceMax = parsePriceToCents(form.priceMax);
  const mileageMin = intOrNull(form.mileageMin);
  const mileageMax = intOrNull(form.mileageMax);

  const errors: Record<string, string | undefined> = {
    name: serverError('name')
      ?? (form.name.trim().length > NAME_MAX ? `Use até ${NAME_MAX} caracteres.` : undefined)
      ?? (touched && !form.name.trim() ? 'Informe um nome para o alvo.' : undefined),
    category: touched && !form.category ? 'Selecione a categoria.' : undefined,
    brandKey: serverError('brandKey')
      ?? (canonicalKey(form.brandKey).length > KEY_MAX ? `Use até ${KEY_MAX} caracteres.` : undefined)
      ?? (touched && !form.brandKey.trim() ? 'Informe a marca.' : undefined),
    modelKey: serverError('modelKey')
      ?? (canonicalKey(form.modelKey).length > KEY_MAX ? `Use até ${KEY_MAX} caracteres.` : undefined)
      ?? (touched && !form.modelKey.trim() ? 'Informe o modelo.' : undefined),
    versionKey: form.versionKey.trim().length > KEY_MAX ? `Use até ${KEY_MAX} caracteres.` : undefined,
    modelYearMin: yearMin === undefined || (yearMin != null && (yearMin < 1900 || yearMin > 2100))
      ? 'Ano entre 1900 e 2100.' : undefined,
    modelYearMax: yearMax === undefined || (yearMax != null && (yearMax < 1900 || yearMax > 2100))
      ? 'Ano entre 1900 e 2100.'
      : yearMin != null && yearMax != null && yearMin > yearMax
        ? 'Ano mínimo maior que o máximo.' : undefined,
    priceMin: serverError('priceMin')
      ?? (priceMin === undefined ? 'Preço inválido. Ex.: 50000 ou 50.000,50 (até R$ 100 milhões).' : undefined),
    priceMax: serverError('priceMax')
      ?? (priceMax === undefined
        ? 'Preço inválido. Ex.: 90000 ou 90.000,00 (até R$ 100 milhões).'
        : priceMin != null && priceMax != null && priceMin > priceMax
          ? 'Preço mínimo maior que o máximo.' : undefined),
    mileageMin: mileageMin === undefined || (mileageMin != null && mileageMin > 10_000_000)
      ? 'Quilometragem entre 0 e 10.000.000.' : undefined,
    mileageMax: mileageMax === undefined || (mileageMax != null && mileageMax > 10_000_000)
      ? 'Quilometragem entre 0 e 10.000.000.'
      : mileageMin != null && mileageMax != null && mileageMin > mileageMax
        ? 'Quilometragem mínima maior que a máxima.' : undefined,
    city: form.city.trim().length > KEY_MAX ? `Use até ${KEY_MAX} caracteres.` : undefined,
  };
  const valid = !!form.name.trim() && !!form.category && !!form.brandKey.trim() && !!form.modelKey.trim()
    && Object.values(errors).every((value) => !value);

  const addFeature = () => {
    const feature = canonicalKey(featureInput);
    if (!feature) return;
    if (!FEATURE_PATTERN.test(feature)) {
      setError({
        kind: 'validation',
        title: 'Item inválido',
        message: 'Use letras minúsculas, números, hífen ou sublinhado, começando por letra ou número (ex.: teto-solar).',
        retryable: false,
        fieldErrors: {},
      });
      return;
    }
    if (form.features.includes(feature)) { setFeatureInput(''); return; }
    if (form.features.length >= FEATURES_MAX) return;
    set('features', [...form.features, feature].sort());
    setFeatureInput('');
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!valid || sending || readOnly || !form.category) return;
    // Item digitado e ainda não adicionado entra no envio (não se perde);
    // item inválido barra o envio com a mesma mensagem do botão Adicionar.
    const pendingFeature = canonicalKey(featureInput);
    if (pendingFeature && !FEATURE_PATTERN.test(pendingFeature)) {
      setError({
        kind: 'validation',
        title: 'Item inválido',
        message: 'Use letras minúsculas, números, hífen ou sublinhado, começando por letra ou número (ex.: teto-solar).',
        retryable: false,
        fieldErrors: {},
      });
      return;
    }
    const features = pendingFeature && !form.features.includes(pendingFeature)
      ? [...form.features, pendingFeature].sort().slice(0, FEATURES_MAX)
      : form.features;
    const input: CreateResearchTargetInput = {
      name: form.name.trim(),
      category: form.category,
      brandKey: canonicalKey(form.brandKey),
      modelKey: canonicalKey(form.modelKey),
      versionKey: form.versionKey.trim() ? canonicalKey(form.versionKey) : null,
      modelYearMin: yearMin ?? null,
      modelYearMax: yearMax ?? null,
      priceMinCents: priceMin ?? null,
      priceMaxCents: priceMax ?? null,
      mileageMin: mileageMin ?? null,
      mileageMax: mileageMax ?? null,
      fuel: (form.fuel || null) as ResearchTarget['fuel'],
      transmission: (form.transmission || null) as ResearchTarget['transmission'],
      state: form.state || null,
      city: form.city.trim() ? canonicalKey(form.city) : null,
      sellerType: (form.sellerType || null) as ResearchTarget['sellerType'],
      features,
      enabled: form.enabled,
    };
    setSending(true);
    setError(null);
    try {
      const saved = target
        ? await researchApi.updateTarget(project.id, target.id, input)
        : await researchApi.createTarget(project.id, input);
      toast(target ? 'Alvo atualizado.' : 'Alvo cadastrado.', 'success');
      onSaved(saved);
      navigate(`/lojista/projetos/${project.id}/alvos/${saved.id}`);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      // 409 com mensagem própria, sem expor identidade interna/fingerprint.
      // Discrimina pelo código estável quando o servidor o distingue
      // (limit_exceeded); duplicidade/teto de alvos hoje vêm com código
      // genérico, então a mensagem é o discriminador restante.
      if (presentation.kind === 'conflict') {
        const raw = caught instanceof Error ? caught.message : '';
        const isLimit = presentation.code === 'limit_exceeded' || raw.includes('máximo de 100');
        const isArchived = !isLimit && raw.includes('arquivado');
        setError({
          ...presentation,
          title: isLimit ? 'Limite de alvos atingido' : isArchived ? 'Projeto arquivado' : 'Alvo duplicado',
          message: isLimit
            ? `Este projeto já tem o máximo de ${TARGETS_MAX} alvos. Exclua um alvo existente para cadastrar outro.`
            : isArchived
              ? 'Projeto arquivado é somente leitura: alvos não podem ser criados nem editados.'
              : 'Já existe um alvo com esses mesmos filtros neste projeto. Altere algum filtro ou edite o alvo existente.',
        });
      } else {
        setError(presentation);
      }
    } finally {
      setSending(false);
    }
  };

  const remove = async () => {
    if (!target || deleting) return;
    setDeleting(true);
    try {
      await researchApi.deleteTarget(project.id, target.id);
      toast('Alvo excluído.', 'success');
      navigate(`/lojista/projetos/${project.id}/alvos`);
    } catch (caught) {
      setError(researchErrorPresentation(caught));
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h1 style={{ overflowWrap: 'anywhere' }}>{target ? target.name : 'Novo alvo'}</h1>
          <p className="muted">{project.name} · {RESEARCH_PROJECT_STATUS_LABEL[project.status]}</p>
        </div>
        {target && (
          <Badge tone={target.enabled ? 'green' : 'gray'}>{target.enabled ? 'Ativo' : 'Inativo'}</Badge>
        )}
      </div>
      <div className="alert info" role="note">
        {project.status === 'archived'
          ? 'Projeto arquivado: alvo somente para leitura.'
          : readOnly
            ? 'Você pode ler este cadastro. Criar e editar alvos é do gerente ou do proprietário.'
            : 'Cadastro de filtros do segmento. Salvar não executa nem monitora nada nesta etapa.'}
      </div>

      <form onSubmit={submit} noValidate className="col" style={{ gap: 16 }}>
        {error && (
          <div className="alert" role="alert">
            <strong>{error.title}.</strong> {error.message}
          </div>
        )}

        <section className="card col" style={{ gap: 12 }} aria-label="Identificação do alvo">
          <h2>Identificação</h2>
          <Field label="Nome do alvo" error={errors.name} hint={`${form.name.trim().length}/${NAME_MAX} caracteres`}>
            <input
              value={form.name}
              disabled={readOnly}
              maxLength={NAME_MAX + 20}
              onChange={(event) => set('name', event.target.value)}
              aria-invalid={!!errors.name}
              aria-label="Nome do alvo" placeholder="Ex.: SUVs flex até 90 mil"
            />
          </Field>
          <div className="form-grid two">
            <Field label="Categoria" error={errors.category}>
              <select aria-label="Categoria"
                className="input"
                value={form.category}
                disabled={readOnly}
                aria-invalid={!!errors.category}
                onChange={(event) => {
                  set('category', event.target.value as 'car' | 'motorcycle' | '');
                  if (!showFree) { set('brandKey', ''); set('modelKey', ''); }
                }}
              >
                {!form.category && <option value="">Não informada — selecione</option>}
                <option value="car">Carro</option>
                <option value="motorcycle">Moto</option>
              </select>
            </Field>
            <Field label="Estado do alvo">
              <select
                className="input"
                aria-label="Estado do alvo" value={form.enabled ? 'enabled' : 'disabled'}
                disabled={readOnly}
                onChange={(event) => set('enabled', event.target.value === 'enabled')}
              >
                <option value="enabled">Ativo</option>
                <option value="disabled">Inativo</option>
              </select>
            </Field>
          </div>

          {!showFree ? (
            <>
              <div className="form-grid two">
                <Field label="Marca" error={errors.brandKey}>
                  <select
                    className="input"
                    aria-label="Marca" value={chosenBrand?.brandKey ?? ''}
                    disabled={readOnly || catalog === null}
                    onChange={(event) => { set('brandKey', event.target.value); set('modelKey', ''); }}
                    aria-invalid={!!errors.brandKey}
                  >
                    <option value="">{catalog === null ? 'Carregando catálogo…' : 'Selecione…'}</option>
                    {brands.map((brand) => (
                      <option key={brand.brandKey} value={brand.brandKey}>{brand.brand}</option>
                    ))}
                  </select>
                </Field>
                <Field label="Modelo" error={errors.modelKey}>
                  <select
                    className="input"
                    aria-label="Modelo" value={inCatalog ? canonicalKey(form.modelKey) : ''}
                    disabled={readOnly || !chosenBrand}
                    onChange={(event) => set('modelKey', event.target.value)}
                    aria-invalid={!!errors.modelKey}
                  >
                    <option value="">Selecione…</option>
                    {(chosenBrand?.models ?? []).map((model) => (
                      <option key={model.modelKey} value={model.modelKey}>{model.model}</option>
                    ))}
                  </select>
                </Field>
              </div>
              {!readOnly && (
                <button type="button" className="link-btn" onClick={() => setFreeBrandModel(true)}>
                  Marca ou modelo não está no catálogo
                </button>
              )}
            </>
          ) : (
            <>
              <div className="form-grid two">
                <Field label="Marca" error={errors.brandKey} hint="Chave normalizada em minúsculas ao salvar.">
                  <input
                    value={form.brandKey}
                    disabled={readOnly}
                    maxLength={KEY_MAX + 20}
                    onChange={(event) => set('brandKey', event.target.value)}
                    aria-invalid={!!errors.brandKey}
                    aria-label="Marca" placeholder="Ex.: Volkswagen"
                  />
                </Field>
                <Field label="Modelo" error={errors.modelKey} hint="Chave normalizada em minúsculas ao salvar.">
                  <input
                    value={form.modelKey}
                    disabled={readOnly}
                    maxLength={KEY_MAX + 20}
                    onChange={(event) => set('modelKey', event.target.value)}
                    aria-invalid={!!errors.modelKey}
                    aria-label="Modelo" placeholder="Ex.: T-Cross"
                  />
                </Field>
              </div>
              {catalogError && (
                <p className="small muted">Catálogo do Radar indisponível agora; marca e modelo podem ser digitados.</p>
              )}
              {!readOnly && !catalogError && (
                <button type="button" className="link-btn" onClick={() => setFreeBrandModel(false)}>
                  Usar o catálogo do Radar
                </button>
              )}
            </>
          )}

          <Field label="Versão (opcional)" error={errors.versionKey} hint="Normalizada em minúsculas; vazio significa qualquer versão.">
            <input
              value={form.versionKey}
              disabled={readOnly}
              maxLength={KEY_MAX + 20}
              onChange={(event) => set('versionKey', event.target.value)}
              aria-invalid={!!errors.versionKey}
              aria-label="Versão" placeholder="Ex.: highline"
            />
          </Field>
        </section>

        <section className="card col" style={{ gap: 12 }} aria-label="Faixas do alvo">
          <h2>Faixas</h2>
          <div className="form-grid two">
            <Field label="Ano mínimo (opcional)" error={errors.modelYearMin}>
              <input inputMode="numeric" value={form.modelYearMin} disabled={readOnly}
                onChange={(event) => set('modelYearMin', event.target.value)} aria-invalid={!!errors.modelYearMin} aria-label="Ano mínimo" placeholder="Ex.: 2020" />
            </Field>
            <Field label="Ano máximo (opcional)" error={errors.modelYearMax}>
              <input inputMode="numeric" value={form.modelYearMax} disabled={readOnly}
                onChange={(event) => set('modelYearMax', event.target.value)} aria-invalid={!!errors.modelYearMax} aria-label="Ano máximo" placeholder="Ex.: 2024" />
            </Field>
            <Field label="Preço mínimo em R$ (opcional)" error={errors.priceMin}
              hint={priceMin != null ? `Interpretado como ${brl(priceMin)}.` : 'Ex.: 50.000 ou 50.000,50.'}>
              <input inputMode="decimal" value={form.priceMin} disabled={readOnly}
                onChange={(event) => set('priceMin', event.target.value)} aria-invalid={!!errors.priceMin} aria-label="Preço mínimo em R$" placeholder="Ex.: 50.000" />
            </Field>
            <Field label="Preço máximo em R$ (opcional)" error={errors.priceMax}
              hint={priceMax != null ? `Interpretado como ${brl(priceMax)}.` : 'Ex.: 90.000 ou 90.000,00.'}>
              <input inputMode="decimal" value={form.priceMax} disabled={readOnly}
                onChange={(event) => set('priceMax', event.target.value)} aria-invalid={!!errors.priceMax} aria-label="Preço máximo em R$" placeholder="Ex.: 90.000" />
            </Field>
            <Field label="Quilometragem mínima (opcional)" error={errors.mileageMin}>
              <input inputMode="numeric" value={form.mileageMin} disabled={readOnly}
                onChange={(event) => set('mileageMin', event.target.value)} aria-invalid={!!errors.mileageMin} aria-label="Quilometragem mínima" placeholder="Ex.: 0" />
            </Field>
            <Field label="Quilometragem máxima (opcional)" error={errors.mileageMax}>
              <input inputMode="numeric" value={form.mileageMax} disabled={readOnly}
                onChange={(event) => set('mileageMax', event.target.value)} aria-invalid={!!errors.mileageMax} aria-label="Quilometragem máxima" placeholder="Ex.: 80000" />
            </Field>
          </div>
        </section>

        <section className="card col" style={{ gap: 12 }} aria-label="Características do alvo">
          <h2>Características</h2>
          <div className="form-grid two">
            <Field label="Combustível (opcional)">
              <select aria-label="Combustível" className="input" value={form.fuel} disabled={readOnly}
                onChange={(event) => set('fuel', event.target.value)}>
                <option value="">Qualquer</option>
                {Object.entries(FUEL_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </Field>
            <Field label="Câmbio (opcional)">
              <select aria-label="Câmbio" className="input" value={form.transmission} disabled={readOnly}
                onChange={(event) => set('transmission', event.target.value)}>
                <option value="">Qualquer</option>
                {Object.entries(TRANSMISSION_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </Field>
            <Field label="UF (opcional)">
              <select aria-label="UF" className="input" value={form.state} disabled={readOnly}
                onChange={(event) => set('state', event.target.value)}>
                <option value="">Qualquer</option>
                {UFS.map((uf) => <option key={uf} value={uf}>{uf}</option>)}
              </select>
            </Field>
            <Field
              label="Cidade (opcional)"
              error={errors.city}
              hint="Acentos são preservados: “São Paulo” e “Sao Paulo” são alvos diferentes."
            >
              <input value={form.city} disabled={readOnly} maxLength={KEY_MAX + 20}
                onChange={(event) => set('city', event.target.value)} aria-invalid={!!errors.city}
                aria-label="Cidade" placeholder="Ex.: São Paulo" />
            </Field>
            <Field label="Tipo de vendedor (opcional)">
              <select aria-label="Tipo de vendedor" className="input" value={form.sellerType} disabled={readOnly}
                onChange={(event) => set('sellerType', event.target.value)}>
                <option value="">Qualquer</option>
                {Object.entries(SELLER_TYPE_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </Field>
          </div>

          <Field label={`Itens e opcionais (${form.features.length}/${FEATURES_MAX})`}
            hint="Um por vez, sem espaços: ex.: teto-solar, couro, multimidia. Item digitado entra ao salvar.">
            <div className="row" style={{ gap: 8 }}>
              <input
                value={featureInput}
                disabled={readOnly}
                onChange={(event) => setFeatureInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') { event.preventDefault(); addFeature(); }
                }}
                placeholder="Ex.: teto-solar"
                aria-label="Novo item ou opcional"
              />
              {!readOnly && (
                <button type="button" className="btn" onClick={addFeature}
                  disabled={!featureInput.trim() || form.features.length >= FEATURES_MAX}>
                  Adicionar
                </button>
              )}
            </div>
          </Field>
          {form.features.length > 0 && (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }} aria-label="Itens cadastrados">
              {form.features.map((feature) => (
                <span key={feature} className="chip chip-on">
                  {feature}
                  {!readOnly && (
                    <button
                      type="button"
                      className="link-btn"
                      aria-label={`Remover ${feature}`}
                      onClick={() => set('features', form.features.filter((item) => item !== feature))}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
        </section>

        {!readOnly && (
          <div className="row" style={{ gap: 10, justifyContent: 'flex-end' }}>
            <Link to={`/lojista/projetos/${project.id}/alvos`} className="btn btn-ghost">Cancelar</Link>
            <button type="submit" className="btn btn-primary" disabled={sending}>
              {sending ? 'Salvando…' : target ? 'Salvar alterações' : 'Cadastrar alvo'}
            </button>
          </div>
        )}
      </form>

      {target && (
        <section className="card col" style={{ gap: 12 }} aria-label="Excluir alvo">
          <h2>Excluir</h2>
          {canAdmin ? (
            <>
              <p className="muted">
                Excluir remove este cadastro de filtros. Pedidos já registrados mantêm a cópia
                dos alvos da época da criação.
              </p>
              <div className="s-research-actions">
                <button type="button" className="btn btn-red" disabled={deleting}
                  onClick={() => setConfirmDelete(true)}>
                  Excluir alvo
                </button>
              </div>
            </>
          ) : (
            <p className="muted">
              {project.status === 'archived'
                ? 'Projeto arquivado: a exclusão de alvos está indisponível; o cadastro permanece somente para leitura.'
                : 'Somente o proprietário pode excluir este alvo.'}
            </p>
          )}
        </section>
      )}

      {confirmDelete && target && (
        <Modal title="Excluir alvo" onClose={() => !deleting && setConfirmDelete(false)}>
          <p>
            Excluir <strong>{target.name}</strong>? O cadastro de filtros sai do projeto.
            Pedidos já registrados não mudam.
          </p>
          <div className="row" style={{ gap: 10, marginTop: 16, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" disabled={deleting}
              onClick={() => setConfirmDelete(false)}>
              Cancelar
            </button>
            <button type="button" className="btn btn-red" disabled={deleting}
              onClick={() => void remove()}>
              {deleting ? 'Excluindo…' : 'Excluir'}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
