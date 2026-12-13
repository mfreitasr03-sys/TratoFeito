import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Badge, Empty, Field, Modal, Spinner, useToast } from '../../components/ui';
import { dateTime } from '../../lib/format';
import {
  RESEARCH_AGENT_STATUS_LABEL,
  RESEARCH_PROJECT_STATUS_LABEL,
  canAdminResearch,
  canWriteResearch,
  researchApi,
  researchErrorPresentation,
  type CreateResearchAgentInput,
  type ResearchAgent,
  type ResearchAgentLimits,
  type ResearchAgentStatus,
  type ResearchAgentTool,
  type ResearchErrorPresentation,
  type ResearchProject,
  type ResearchToolName,
} from '../../lib/research';
import { useSession } from '../../lib/session';
import { ResearchProjectGate as ProjectGate, useResearchProject as useProject } from './ResearchShared';

const OBJECTIVE_MAX = 2_000;

/**
 * Nomes amigáveis são texto de UI; o nome técnico acompanha sempre.
 * Nenhuma descrição promete execução, dado ou resultado: é catálogo.
 */
export const RESEARCH_TOOL_LABEL: Record<ResearchToolName, { name: string; scope: string }> = {
  'radar.indicator': { name: 'Indicadores do Radar', scope: 'Referência aos indicadores de segmento do Radar.' },
  'radar.compare': { name: 'Comparação do Radar', scope: 'Referência à comparação de segmentos do Radar.' },
  'radar.deep_analysis': { name: 'Análise aprofundada do Radar', scope: 'Referência à análise aprofundada do Radar.' },
  'inventory.read': { name: 'Leitura de estoque', scope: 'Referência à leitura do estoque da loja.' },
  'leads.read': { name: 'Leitura de leads', scope: 'Referência à leitura dos leads da loja.' },
  'leads.classify': { name: 'Classificação de leads', scope: 'Referência à classificação de leads da loja.' },
  'chat.assist_read': { name: 'Leitura assistida de conversas', scope: 'Referência à leitura assistida das conversas da loja.' },
  'credits.read': { name: 'Leitura de créditos', scope: 'Referência à leitura do saldo de créditos da loja.' },
};

export const CATALOG_ONLY_LABEL = 'Somente catálogo — sem execução nesta etapa';

export function agentStatusTone(status: ResearchAgentStatus): 'green' | 'amber' | 'gray' | '' {
  if (status === 'active') return 'green';
  if (status === 'paused') return 'amber';
  if (status === 'archived') return 'gray';
  return '';
}

/** Limites declarados exibidos como registro; vazio = não declarado. */
export function agentLimitsSummary(limits: ResearchAgentLimits): string[] {
  const parts: string[] = [];
  if (limits.requestsPerDay != null) parts.push(`${limits.requestsPerDay} pedidos/dia declarados`);
  if (limits.planStepsPerRequest != null) parts.push(`${limits.planStepsPerRequest} passos/pedido declarados`);
  if (limits.annotationsPerRequest != null) parts.push(`${limits.annotationsPerRequest} anotações/pedido declaradas`);
  return parts;
}

function useCatalog(storeId: string | undefined) {
  const [tools, setTools] = useState<ResearchAgentTool[] | null>(null);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    if (!storeId) return;
    const id = ++sequence.current;
    try {
      const data = await researchApi.listAgentTools();
      if (id !== sequence.current) return;
      setTools(data.items);
      setError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setTools(null);
      setError(researchErrorPresentation(caught));
    }
  }, [storeId]);
  useEffect(() => {
    setTools(null);
    setError(null);
    void load();
  }, [load]);
  return { tools, error, load };
}

function CatalogList({ tools }: { tools: ResearchAgentTool[] }) {
  return (
    <ul className="s-research-list">
      {tools.map((tool) => (
        <li key={tool.name} className="card s-research-card">
          <div className="row" style={{ justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <h3>{RESEARCH_TOOL_LABEL[tool.name].name}</h3>
            <Badge tone="gray">{CATALOG_ONLY_LABEL}</Badge>
          </div>
          <p className="muted">{RESEARCH_TOOL_LABEL[tool.name].scope}</p>
          <p className="small faint s-research-meta">{tool.name}</p>
        </li>
      ))}
    </ul>
  );
}

/** Objetivo longo truncado na lista/seletor; texto completo no detalhe. */
export function truncateObjective(objective: string, max = 120): string {
  const text = objective.trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

type StatusFilter = 'all' | ResearchAgentStatus;
const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'Todos' },
  { value: 'draft', label: 'Rascunho' },
  { value: 'active', label: 'Ativos' },
  { value: 'paused', label: 'Pausados' },
  { value: 'archived', label: 'Arquivados' },
];

/**
 * Fatia 3 da interface B1: agentes de pesquisa e catálogo.
 * Cadastro e configuração somente; nenhum agente executa nesta etapa.
 */
export function ResearchAgents() {
  const { projectId = '' } = useParams();
  const { store } = useSession();
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const catalog = useCatalog(store?.id);
  const [items, setItems] = useState<ResearchAgent[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const sequence = useRef(0);
  const storeId = store?.id;
  const canWrite = canWriteResearch(store?.role) && project?.status !== 'archived';

  const load = useCallback(async (nextPage: number, append: boolean, nextFilter: StatusFilter) => {
    if (!storeId || !projectId) return;
    const id = ++sequence.current;
    if (append) setLoadingMore(true); else setLoading(true);
    try {
      const data = await researchApi.listAgents(projectId, {
        page: nextPage,
        status: nextFilter === 'all' ? undefined : nextFilter,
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
                <h1>Agentes de pesquisa de {current.name}</h1>
                <p className="muted">
                  {RESEARCH_PROJECT_STATUS_LABEL[current.status]} · {total}{' '}
                  {total === 1 ? 'agente cadastrado' : 'agentes cadastrados'}
                  {filter !== 'all' ? ' neste estado' : ''}
                </p>
              </div>
              {canWrite && (
                <Link to={`/lojista/projetos/${projectId}/agentes/novo`} className="btn btn-primary">
                  Novo agente de pesquisa
                </Link>
              )}
            </div>
            <div className="alert info" role="note">
              {current.status === 'archived'
                ? 'Projeto arquivado: agentes somente para leitura. Arquivar um agente ainda não arquivado continua possível para o proprietário.'
                : 'Agente de pesquisa é cadastro e configuração: objetivo, ferramentas do catálogo e limites declarados. Nada é executado nesta etapa.'}
            </div>
            <div className="row s-research-filter" style={{ gap: 8, flexWrap: 'wrap' }} role="group" aria-label="Filtrar agentes por estado">
              {STATUS_FILTERS.map((option) => (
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
              <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando agentes">
                <span className="sr" role="status">Carregando agentes…</span>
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
                  title={filter === 'all' ? 'Nenhum agente de pesquisa ainda' : 'Nenhum agente neste estado'}
                  text="Um agente de pesquisa cadastra objetivo, ferramentas do catálogo e limites declarados dentro do projeto."
                  action={canWrite && filter === 'all' ? (
                    <Link to={`/lojista/projetos/${projectId}/agentes/novo`} className="btn btn-primary">
                      Cadastrar primeiro agente
                    </Link>
                  ) : undefined}
                />
              </section>
            )}
            {items.length > 0 && (
              <ul className="s-research-list">
                {items.map((agent) => (
                  <li key={agent.id} className="card s-research-card">
                    <div className="row" style={{ justifyContent: 'space-between', gap: 10 }}>
                      <h2 style={{ overflowWrap: 'anywhere' }}>
                        <Link
                          to={`/lojista/projetos/${projectId}/agentes/${agent.id}`}
                          title={agent.objective}
                          aria-label={`Agente de pesquisa: ${truncateObjective(agent.objective, 200)}`}
                        >
                          {truncateObjective(agent.objective)}
                        </Link>
                      </h2>
                      <Badge tone={agentStatusTone(agent.status)}>
                        {RESEARCH_AGENT_STATUS_LABEL[agent.status]}
                      </Badge>
                    </div>
                    <p className="muted">
                      {agent.tools.length
                        ? agent.tools.map((tool) => RESEARCH_TOOL_LABEL[tool].name).join(' · ')
                        : 'Nenhuma ferramenta selecionada'}
                    </p>
                    <p className="small faint s-research-meta">
                      Atualizado em {dateTime(agent.updatedAt)}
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

            <section className="col" style={{ gap: 12 }} aria-label="Catálogo de ferramentas">
              <div>
                <h2>Catálogo de ferramentas</h2>
                <p className="muted">
                  Ferramentas disponíveis para configuração. {CATALOG_ONLY_LABEL}: selecionar
                  uma ferramenta não liga nada.
                </p>
              </div>
              {catalog.tools && <CatalogList tools={catalog.tools} />}
              {!catalog.tools && !catalog.error && (
                <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando catálogo">
                  <span className="sr" role="status">Carregando catálogo…</span>
                </div>
              )}
              {catalog.error && (
                <div className="alert" role="alert">
                  <strong>{catalog.error.title}.</strong> {catalog.error.message}{' '}
                  {catalog.error.retryable && (
                    <button type="button" className="link-btn" onClick={() => void catalog.load()}>
                      Tentar novamente
                    </button>
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </ProjectGate>
    </div>
  );
}

interface AgentFormState {
  objective: string;
  tools: ResearchToolName[];
  requestsPerDay: string;
  planStepsPerRequest: string;
  annotationsPerRequest: string;
}

function formFromAgent(agent?: ResearchAgent): AgentFormState {
  return {
    objective: agent?.objective ?? '',
    tools: agent?.tools ?? [],
    requestsPerDay: agent?.limits.requestsPerDay?.toString() ?? '',
    planStepsPerRequest: agent?.limits.planStepsPerRequest?.toString() ?? '',
    annotationsPerRequest: agent?.limits.annotationsPerRequest?.toString() ?? '',
  };
}

function limitOrUndefined(
  value: string,
  min: number,
  max: number,
): number | undefined | 'invalid' {
  const text = value.trim();
  if (!text) return undefined;
  if (!/^\d+$/.test(text)) return 'invalid';
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : 'invalid';
}

export function ResearchAgentFormPage({ mode }: { mode: 'create' | 'edit' }) {
  const { projectId = '', agentId = '' } = useParams();
  const { store } = useSession();
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const [agent, setAgent] = useState<ResearchAgent | null>(null);
  const [agentError, setAgentError] = useState<ResearchErrorPresentation | null>(null);
  const [agentLoading, setAgentLoading] = useState(mode === 'edit');
  const sequence = useRef(0);
  const storeId = store?.id;

  const loadAgent = useCallback(async () => {
    if (mode !== 'edit' || !storeId || !projectId || !agentId) return;
    const id = ++sequence.current;
    setAgentLoading(true);
    try {
      const data = await researchApi.getAgent(projectId, agentId);
      if (id !== sequence.current) return;
      setAgent(data);
      setAgentError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setAgent(null);
      setAgentError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) setAgentLoading(false);
    }
  }, [mode, storeId, projectId, agentId]);

  useEffect(() => {
    setAgent(null);
    setAgentError(null);
    void loadAgent();
  }, [loadAgent]);

  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small">
        <Link to={`/lojista/projetos/${projectId}/agentes`}>← Agentes de pesquisa do projeto</Link>
      </p>
      <ProjectGate project={project} error={projectError} loading={projectLoading} onRetry={() => void loadProject()}>
        {(current) => {
          if (mode === 'edit' && agentLoading && !agent) {
            return (
              <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando agente">
                <span className="sr" role="status">Carregando agente…</span>
              </div>
            );
          }
          if (mode === 'edit' && agentError && !agent) {
            return (
              <section className="card" aria-label={agentError.title}>
                <Empty
                  icon={agentError.kind === 'unavailable' ? 'info' : 'alert'}
                  title={agentError.title}
                  text={agentError.message}
                  action={agentError.retryable ? (
                    <button type="button" className="btn" onClick={() => void loadAgent()}>
                      Tentar novamente
                    </button>
                  ) : (
                    <Link to={`/lojista/projetos/${projectId}/agentes`} className="btn">
                      Voltar para os agentes
                    </Link>
                  )}
                />
              </section>
            );
          }
          if (mode === 'edit' && !agent) return null;
          return (
            <AgentForm
              key={agent ? `${agent.id}:${agent.updatedAt}` : 'new'}
              project={current}
              agent={agent ?? undefined}
              onSaved={setAgent}
            />
          );
        }}
      </ProjectGate>
    </div>
  );
}

type ConfirmAction = 'pause' | 'resume' | 'archive';

const CONFIRM_TEXT: Record<ConfirmAction, { title: string; text: string; label: string }> = {
  pause: {
    title: 'Pausar agente de pesquisa',
    text: 'Agente pausado rejeita o registro de pedidos manuais novos. Pausar não executa nem interrompe execução alguma: é só o estado do cadastro.',
    label: 'Pausar',
  },
  resume: {
    title: 'Ativar agente de pesquisa',
    text: 'Agente ativo aceita o registro de pedidos manuais novos, se o projeto também estiver ativo. Ativar não executa nada nesta etapa.',
    label: 'Ativar',
  },
  archive: {
    title: 'Arquivar agente de pesquisa',
    text: 'Arquivar é terminal: o agente fica somente leitura, pedidos abertos são retirados e nenhum pedido ou anotação nova é aceito. O histórico permanece legível. Não há retorno do arquivamento.',
    label: 'Arquivar',
  },
};

function AgentForm({
  project,
  agent,
  onSaved,
}: {
  project: ResearchProject;
  agent?: ResearchAgent;
  onSaved: (agent: ResearchAgent) => void;
}) {
  const { store } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const catalog = useCatalog(store?.id);
  const [form, setForm] = useState<AgentFormState>(() => formFromAgent(agent));
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [touched, setTouched] = useState(false);

  const projectArchived = project.status === 'archived';
  const agentArchived = agent?.status === 'archived';
  const canWrite = canWriteResearch(store?.role) && !projectArchived && !agentArchived;
  const canAdmin = canAdminResearch(store?.role);
  const readOnly = !canWrite;

  const set = <K extends keyof AgentFormState>(key: K, value: AgentFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setError((current) => {
      if (!current || !(key in current.fieldErrors)) return current;
      const fieldErrors = { ...current.fieldErrors };
      delete fieldErrors[key as string];
      return { ...current, fieldErrors };
    });
  };

  const toggleTool = (tool: ResearchToolName, checked: boolean) => {
    // Ordem do catálogo preservada; subconjunto sem duplicados (contrato §7).
    const order = (catalog.tools ?? []).map((item) => item.name);
    const next = checked
      ? order.filter((name) => name === tool || form.tools.includes(name))
      : form.tools.filter((name) => name !== tool);
    set('tools', next);
  };

  const serverError = (field: string) => error?.fieldErrors[field]?.[0];
  const requestsPerDay = limitOrUndefined(form.requestsPerDay, 0, 10_000);
  const planSteps = limitOrUndefined(form.planStepsPerRequest, 1, 10);
  const annotations = limitOrUndefined(form.annotationsPerRequest, 0, 1_000);

  const errors: Record<string, string | undefined> = {
    objective: serverError('objective')
      ?? (form.objective.trim().length > OBJECTIVE_MAX ? `Use até ${OBJECTIVE_MAX} caracteres.` : undefined)
      ?? (touched && !form.objective.trim() ? 'Informe o objetivo do agente de pesquisa.' : undefined),
    requestsPerDay: requestsPerDay === 'invalid' ? 'Inteiro entre 0 e 10.000, ou vazio.' : undefined,
    planStepsPerRequest: planSteps === 'invalid' ? 'Inteiro entre 1 e 10, ou vazio.' : undefined,
    annotationsPerRequest: annotations === 'invalid' ? 'Inteiro entre 0 e 1.000, ou vazio.' : undefined,
  };
  // Catálogo indisponível não bloqueia salvar objetivo/limites nem as
  // ferramentas já selecionadas (criar sem ferramenta também é válido).
  const valid = !!form.objective.trim()
    && Object.values(errors).every((value) => !value)
    && (!!catalog.tools || !!catalog.error);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!valid || sending || readOnly) return;
    const limits: ResearchAgentLimits = {};
    if (typeof requestsPerDay === 'number') limits.requestsPerDay = requestsPerDay;
    if (typeof planSteps === 'number') limits.planStepsPerRequest = planSteps;
    if (typeof annotations === 'number') limits.annotationsPerRequest = annotations;
    const input: CreateResearchAgentInput = {
      objective: form.objective.trim(),
      tools: form.tools,
      limits,
    };
    setSending(true);
    setError(null);
    try {
      const saved = agent
        ? await researchApi.updateAgent(project.id, agent.id, input)
        : await researchApi.createAgent(project.id, input);
      toast(agent ? 'Agente de pesquisa atualizado.' : 'Agente de pesquisa cadastrado.', 'success');
      onSaved(saved);
      navigate(`/lojista/projetos/${project.id}/agentes/${saved.id}`);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      if (presentation.kind === 'conflict') {
        setError({
          ...presentation,
          message: projectArchived || agentArchived
            ? 'Este registro está arquivado e não aceita alterações.'
            : 'O estado atual não permite esta ação. Recarregue a tela para ver o estado mais recente.',
        });
      } else {
        setError(presentation);
      }
    } finally {
      setSending(false);
    }
  };

  const runConfirm = async () => {
    if (!agent || !confirm || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = confirm === 'pause'
        ? await researchApi.pauseAgent(project.id, agent.id)
        : confirm === 'resume'
          ? await researchApi.resumeAgent(project.id, agent.id)
          : await researchApi.archiveAgent(project.id, agent.id);
      toast(
        confirm === 'pause'
          ? 'Agente de pesquisa pausado.'
          : confirm === 'resume'
            ? 'Agente de pesquisa ativo.'
            : 'Agente de pesquisa arquivado.',
        'success',
      );
      onSaved(saved);
      setConfirm(null);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      setError(presentation.kind === 'conflict'
        ? { ...presentation, message: 'O estado atual não permite esta ação. Recarregue a tela para ver o estado mais recente.' }
        : presentation);
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  const limitsDeclared = agent ? agentLimitsSummary(agent.limits) : [];

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h1>{agent ? 'Agente de pesquisa' : 'Novo agente de pesquisa'}</h1>
          <p className="muted">
            {project.name}
            {agent ? ` · ${RESEARCH_AGENT_STATUS_LABEL[agent.status]}` : ' · nasce em rascunho'}
          </p>
        </div>
        {agent && (
          <Badge tone={agentStatusTone(agent.status)}>
            {RESEARCH_AGENT_STATUS_LABEL[agent.status]}
          </Badge>
        )}
      </div>

      <div className="alert info" role="note">
        {agentArchived
          ? 'Agente arquivado: somente leitura. O histórico permanece legível e não há retorno do arquivamento.'
          : projectArchived
            ? agent
              ? 'Projeto arquivado: cadastro somente para leitura. O proprietário ainda pode arquivar este agente.'
              : 'Projeto arquivado: não é possível cadastrar um novo agente de pesquisa neste projeto.'
            : 'Cadastro e configuração de agente de pesquisa. Ferramentas são somente catálogo e limites são declarados, sem aplicação automática. Nada é executado nesta etapa.'}
      </div>
      {agent?.status === 'draft' && !projectArchived && (
        <div className="alert" role="note">
          Agente em rascunho rejeita o registro de pedidos manuais novos. Ative quando a
          configuração estiver pronta.
        </div>
      )}
      {error && (
        <div className="alert" role="alert">
          <strong>{error.title}.</strong> {error.message}
        </div>
      )}

      <form className="card col" style={{ gap: 14 }} onSubmit={submit} noValidate>
        <Field
          label="Objetivo"
          error={errors.objective}
          hint={`${form.objective.trim().length}/${OBJECTIVE_MAX} caracteres. Descreva o que este cadastro organiza.`}
        >
          <textarea
            aria-label="Objetivo"
            value={form.objective}
            maxLength={OBJECTIVE_MAX + 20}
            rows={4}
            disabled={readOnly}
            aria-invalid={!!errors.objective}
            onChange={(event) => set('objective', event.target.value)}
            placeholder="Ex.: registrar intenção de acompanhar indicadores do segmento"
          />
        </Field>

        <fieldset className="col" style={{ gap: 10, border: 0, margin: 0, padding: 0 }}>
          <legend style={{ fontWeight: 600 }}>Ferramentas do catálogo</legend>
          <p className="muted" style={{ margin: 0 }}>
            {CATALOG_ONLY_LABEL}. Nenhuma ferramenta selecionada também é válido; selecionar
            não liga nada.
          </p>
          {catalog.tools?.map((tool) => (
            <label key={tool.name} className="s-research-tool">
              <input
                aria-label={RESEARCH_TOOL_LABEL[tool.name].name}
                type="checkbox"
                checked={form.tools.includes(tool.name)}
                disabled={readOnly}
                onChange={(event) => toggleTool(tool.name, event.target.checked)}
              />
              <span>
                <strong>{RESEARCH_TOOL_LABEL[tool.name].name}</strong>{' '}
                <span className="small faint">{tool.name}</span>
                <br />
                <span className="muted">{RESEARCH_TOOL_LABEL[tool.name].scope}</span>{' '}
                <Badge tone="gray">{CATALOG_ONLY_LABEL}</Badge>
              </span>
            </label>
          ))}
          {!catalog.tools && !catalog.error && <p className="muted">Carregando catálogo…</p>}
          {catalog.error && (
            <div className="alert" role="alert">
              <strong>{catalog.error.title}.</strong> {catalog.error.message}{' '}
              Você ainda pode salvar o objetivo, os limites e as ferramentas já selecionadas.{' '}
              {catalog.error.retryable && (
                <button type="button" className="link-btn" onClick={() => void catalog.load()}>
                  Tentar novamente
                </button>
              )}
            </div>
          )}
          {!catalog.tools && form.tools.length > 0 && (
            <p className="muted">
              Ferramentas já selecionadas:{' '}
              {form.tools.map((tool) => RESEARCH_TOOL_LABEL[tool].name).join(' · ')}.
            </p>
          )}
        </fieldset>

        <fieldset className="col" style={{ gap: 10, border: 0, margin: 0, padding: 0 }}>
          <legend style={{ fontWeight: 600 }}>Limites declarados (opcional)</legend>
          <p className="muted" style={{ margin: 0 }}>
            Registro de intenção, sem aplicação automática nesta etapa. Campo vazio significa
            não declarado, não zero.
          </p>
          <div className="grid-2">
            <Field label="Pedidos por dia declarados" error={errors.requestsPerDay} hint="0 a 10.000">
              <input
                aria-label="Pedidos por dia declarados"
                inputMode="numeric"
                value={form.requestsPerDay}
                disabled={readOnly}
                aria-invalid={!!errors.requestsPerDay}
                onChange={(event) => set('requestsPerDay', event.target.value)}
              />
            </Field>
            <Field label="Passos por pedido declarados" error={errors.planStepsPerRequest} hint="1 a 10">
              <input
                aria-label="Passos por pedido declarados"
                inputMode="numeric"
                value={form.planStepsPerRequest}
                disabled={readOnly}
                aria-invalid={!!errors.planStepsPerRequest}
                onChange={(event) => set('planStepsPerRequest', event.target.value)}
              />
            </Field>
            <Field label="Anotações por pedido declaradas" error={errors.annotationsPerRequest} hint="0 a 1.000">
              <input
                aria-label="Anotações por pedido declaradas"
                inputMode="numeric"
                value={form.annotationsPerRequest}
                disabled={readOnly}
                aria-invalid={!!errors.annotationsPerRequest}
                onChange={(event) => set('annotationsPerRequest', event.target.value)}
              />
            </Field>
          </div>
          {agent && (
            <p className="small faint">
              {limitsDeclared.length
                ? `Declarado hoje: ${limitsDeclared.join(' · ')}.`
                : 'Nenhum limite declarado hoje.'}
            </p>
          )}
        </fieldset>

        {canWrite ? (
          <div className="s-research-actions">
            <button type="submit" className="btn btn-primary" disabled={sending}>
              {sending ? 'Enviando…' : agent ? 'Salvar configuração' : 'Cadastrar agente de pesquisa'}
            </button>
            <Link to={`/lojista/projetos/${project.id}/agentes`} className="btn btn-ghost">
              Voltar
            </Link>
          </div>
        ) : (
          <p className="muted">
            {agentArchived || projectArchived
              ? 'Registro somente para leitura.'
              : 'Seu papel nesta loja é de leitura. Gerente e proprietário cadastram e configuram agentes de pesquisa.'}
          </p>
        )}
        {agent && (
          <p className="small faint">
            Criado em {dateTime(agent.createdAt)} · Atualizado em {dateTime(agent.updatedAt)}
          </p>
        )}
      </form>

      {agent && (
        <section className="card col" style={{ gap: 12 }} aria-label="Pedidos manuais do agente">
          <h2>Pedidos manuais</h2>
          <p className="muted">
            Registros de intenção com plano declarado e anotações. Nada é executado nesta etapa.
          </p>
          <div className="s-research-actions">
            <Link
              to={`/lojista/projetos/${project.id}/agentes/${agent.id}/pedidos`}
              className="btn btn-primary"
            >
              Pedidos do agente
            </Link>
          </div>
        </section>
      )}

      {agent && !agentArchived && (
        <section className="card col" style={{ gap: 12 }} aria-label="Estado do agente">
          <h2>Estado do agente</h2>
          <p className="muted">
            Somente agente ativo aceita o registro de pedidos manuais novos, e apenas em projeto
            ativo. Mudar o estado não executa nada.
          </p>
          {canWriteResearch(store?.role) && !projectArchived ? (
            <div className="s-research-actions">
              {agent.status === 'active' && (
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('pause')}>
                  Pausar agente
                </button>
              )}
              {(agent.status === 'draft' || agent.status === 'paused') && (
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('resume')}>
                  Ativar agente
                </button>
              )}
            </div>
          ) : (
            <p className="muted">
              {projectArchived
                ? 'Projeto arquivado bloqueia pausar e ativar agentes.'
                : 'Seu papel nesta loja é de leitura.'}
            </p>
          )}
          {canAdmin ? (
            <>
              <p className="muted">
                Arquivar é terminal, retira pedidos abertos e mantém o histórico legível.
              </p>
              <div className="s-research-actions">
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('archive')}>
                  Arquivar agente
                </button>
              </div>
            </>
          ) : (
            canWriteResearch(store?.role) && (
              <p className="muted">Somente o proprietário pode arquivar este agente.</p>
            )
          )}
        </section>
      )}

      {confirm && agent && (
        <Modal title={CONFIRM_TEXT[confirm].title} onClose={() => !busy && setConfirm(null)}>
          <p>{CONFIRM_TEXT[confirm].text}</p>
          <div className="row" style={{ gap: 10, marginTop: 16, justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => setConfirm(null)}
            >
              Cancelar
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void runConfirm()}
            >
              {busy ? 'Enviando…' : CONFIRM_TEXT[confirm].label}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
