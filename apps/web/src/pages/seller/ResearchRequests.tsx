import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Badge, Empty, Field, Modal, Spinner, useToast } from '../../components/ui';
import { brl, dateTime, km } from '../../lib/format';
import {
  RESEARCH_AGENT_STATUS_LABEL,
  RESEARCH_PROJECT_STATUS_LABEL,
  RESEARCH_REJECTION_LABEL,
  RESEARCH_REQUEST_STATUS_LABEL,
  canWriteResearch,
  researchApi,
  researchErrorPresentation,
  type ResearchAgent,
  type ResearchAnnotation,
  type ResearchAnnotationKind,
  type ResearchErrorPresentation,
  type ResearchProject,
  type ResearchRejectionReason,
  type ResearchRequest,
  type ResearchRequestStatus,
  type ResearchTarget,
  type ResearchTargetSnapshot,
  type ResearchToolName,
} from '../../lib/research';
import { useSession } from '../../lib/session';
import { CATALOG_ONLY_LABEL, RESEARCH_TOOL_LABEL, truncateObjective } from './ResearchAgents';
import { FUEL_LABEL, SELLER_TYPE_LABEL, TRANSMISSION_LABEL } from './ResearchTargets';
import { ResearchProjectGate as ProjectGate, useResearchProject as useProject } from './ResearchShared';

const PLAN_MAX = 10;
const NOTE_MAX = 2_000;
const LABEL_MAX = 120;

/** Chave gerada uma vez por formulário e reutilizada em retentativas. */
export function newIdempotencyKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  return `pedido-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function requestStatusTone(status: ResearchRequestStatus): 'green' | 'amber' | 'gray' | 'red' | '' {
  if (status === 'recorded') return 'green';
  if (status === 'requested') return 'amber';
  if (status === 'rejected') return 'red';
  return 'gray';
}

/** Resumo do snapshot só com filtros preenchidos; registro imutável da criação. */
export function snapshotSummary(snapshot: ResearchTargetSnapshot): string[] {
  const parts: string[] = [];
  if (snapshot.category) parts.push(snapshot.category === 'motorcycle' ? 'Moto' : 'Carro');
  parts.push(`${snapshot.brandKey} ${snapshot.modelKey}`);
  if (snapshot.versionKey) parts.push(snapshot.versionKey);
  if (snapshot.modelYearMin != null || snapshot.modelYearMax != null) {
    parts.push(`Ano ${snapshot.modelYearMin ?? '…'}–${snapshot.modelYearMax ?? '…'}`);
  }
  if (snapshot.priceMinCents != null || snapshot.priceMaxCents != null) {
    parts.push(`${snapshot.priceMinCents != null ? brl(snapshot.priceMinCents) : '…'}–${snapshot.priceMaxCents != null ? brl(snapshot.priceMaxCents) : '…'}`);
  }
  if (snapshot.mileageMin != null || snapshot.mileageMax != null) {
    parts.push(`${snapshot.mileageMin != null ? km(snapshot.mileageMin) : '…'}–${snapshot.mileageMax != null ? km(snapshot.mileageMax) : '…'}`);
  }
  if (snapshot.fuel) parts.push(FUEL_LABEL[snapshot.fuel]);
  if (snapshot.transmission) parts.push(TRANSMISSION_LABEL[snapshot.transmission]);
  if (snapshot.state || snapshot.city) parts.push([snapshot.city, snapshot.state].filter(Boolean).join('/'));
  if (snapshot.sellerType) parts.push(`Vendedor: ${SELLER_TYPE_LABEL[snapshot.sellerType]}`);
  if (snapshot.features.length) parts.push(`Itens: ${snapshot.features.join(', ')}`);
  return parts;
}

function useAgent(projectId: string, agentId: string, storeId: string | undefined) {
  const [agent, setAgent] = useState<ResearchAgent | null>(null);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    if (!storeId || !projectId || !agentId) return;
    const id = ++sequence.current;
    setLoading(true);
    try {
      const data = await researchApi.getAgent(projectId, agentId);
      if (id !== sequence.current) return;
      setAgent(data);
      setError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setAgent(null);
      setError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) setLoading(false);
    }
  }, [storeId, projectId, agentId]);
  useEffect(() => {
    setAgent(null);
    setError(null);
    void load();
  }, [load]);
  return { agent, error, loading, load };
}

function AgentGate({
  agent, error, loading, onRetry, backTo, children,
}: {
  agent: ResearchAgent | null;
  error: ResearchErrorPresentation | null;
  loading: boolean;
  onRetry: () => void;
  backTo: string;
  children: (agent: ResearchAgent) => ReactNode;
}) {
  if (loading && !agent) {
    return (
      <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando agente">
        <span className="sr" role="status">Carregando agente…</span>
      </div>
    );
  }
  if (error && !agent) {
    return (
      <section className="card" aria-label={error.title}>
        <Empty
          icon={error.kind === 'unavailable' ? 'info' : 'alert'}
          title={error.title}
          text={error.message}
          action={error.retryable ? (
            <button type="button" className="btn" onClick={onRetry}>Tentar novamente</button>
          ) : (
            <Link to={backTo} className="btn">Voltar para os agentes</Link>
          )}
        />
      </section>
    );
  }
  return agent ? <>{children(agent)}</> : null;
}

/** Alvos do projeto para seletores (teto de 100/projeto cabe numa página). */
function useTargets(projectId: string, storeId: string | undefined) {
  const [targets, setTargets] = useState<ResearchTarget[]>([]);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    if (!storeId || !projectId) return;
    const id = ++sequence.current;
    setLoading(true);
    try {
      const data = await researchApi.listTargets(projectId, { page: 1, pageSize: 100 });
      if (id !== sequence.current) return;
      setTargets(data.items);
      setError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setTargets([]);
      setError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) setLoading(false);
    }
  }, [storeId, projectId]);
  useEffect(() => {
    setTargets([]);
    setError(null);
    void load();
  }, [load]);
  return { targets, error, loading, load };
}

type StatusFilter = 'all' | ResearchRequestStatus;
const STATUS_FILTERS: { value: StatusFilter; label: string }[] = [
  { value: 'all', label: 'Todos' },
  { value: 'requested', label: 'Registrados' },
  { value: 'recorded', label: 'Confirmados' },
  { value: 'withdrawn', label: 'Retirados' },
  { value: 'rejected', label: 'Rejeitados' },
];

/**
 * Fatia 4 da interface B1: pedidos manuais e anotações.
 * Pedido é registro de intenção com plano declarado; nada é executado.
 */
export function ResearchRequests() {
  const { projectId = '', agentId = '' } = useParams();
  const { store } = useSession();
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const agentState = useAgent(projectId, agentId, store?.id);
  const [items, setItems] = useState<ResearchRequest[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const sequence = useRef(0);
  const storeId = store?.id;
  const canWrite = canWriteResearch(store?.role);
  const base = `/lojista/projetos/${projectId}/agentes/${agentId}`;

  const load = useCallback(async (nextPage: number, append: boolean, nextFilter: StatusFilter) => {
    if (!storeId || !projectId || !agentId) return;
    const id = ++sequence.current;
    if (append) setLoadingMore(true); else setLoading(true);
    try {
      const data = await researchApi.listRequests(projectId, agentId, {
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
  }, [storeId, projectId, agentId]);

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
        <Link to={base}>← Agente de pesquisa</Link>
        {' · '}
        <Link to={`/lojista/projetos/${projectId}`}>Projeto</Link>
      </p>
      <ProjectGate project={project} error={projectError} loading={projectLoading} onRetry={() => void loadProject()}>
        {(currentProject) => (
          <AgentGate
            agent={agentState.agent}
            error={agentState.error}
            loading={agentState.loading}
            onRetry={() => void agentState.load()}
            backTo={`/lojista/projetos/${projectId}/agentes`}
          >
            {(agent) => (
              <>
                <div className="page-head" style={{ marginBottom: 0 }}>
                  <div>
                    <h1>Pedidos de {currentProject.name}</h1>
                    <p className="muted">
                      Agente {RESEARCH_AGENT_STATUS_LABEL[agent.status].toLowerCase()} · {total}{' '}
                      {total === 1 ? 'pedido registrado' : 'pedidos registrados'}
                      {filter !== 'all' ? ' neste estado' : ''}
                    </p>
                  </div>
                  {canWrite && (
                    <Link to={`${base}/pedidos/novo`} className="btn btn-primary">
                      Novo pedido manual
                    </Link>
                  )}
                </div>
                <div className="alert info" role="note">
                  Pedido manual é registro de intenção com plano declarado passo a passo.
                  Nada é executado nesta etapa e não há resultado a acompanhar.
                </div>
                <div className="row s-research-filter" style={{ gap: 8, flexWrap: 'wrap' }} role="group" aria-label="Filtrar pedidos por estado">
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
                  <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando pedidos">
                    <span className="sr" role="status">Carregando pedidos…</span>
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
                      title={filter === 'all' ? 'Nenhum pedido ainda' : 'Nenhum pedido neste estado'}
                      text="Um pedido manual registra a intenção e o plano declarado para este agente de pesquisa, sem executar nada."
                      action={canWrite && filter === 'all' ? (
                        <Link to={`${base}/pedidos/novo`} className="btn btn-primary">
                          Registrar primeiro pedido
                        </Link>
                      ) : undefined}
                    />
                  </section>
                )}
                {items.length > 0 && (
                  <ul className="s-research-list">
                    {items.map((request) => (
                      <li key={request.id} className="card s-research-card">
                        <div className="row" style={{ justifyContent: 'space-between', gap: 10 }}>
                          <h2>
                            <Link to={`${base}/pedidos/${request.id}`}>
                              Pedido de {dateTime(request.createdAt)}
                            </Link>
                          </h2>
                          <Badge tone={requestStatusTone(request.status)}>
                            {RESEARCH_REQUEST_STATUS_LABEL[request.status]}
                          </Badge>
                        </div>
                        <p className="muted">
                          Plano declarado com {request.plan.length}{' '}
                          {request.plan.length === 1 ? 'passo' : 'passos'}:{' '}
                          {request.plan.map((step) => RESEARCH_TOOL_LABEL[step.tool].name).join(' · ')}
                        </p>
                        <p className="small faint s-research-meta">
                          Atualizado em {dateTime(request.updatedAt)}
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
          </AgentGate>
        )}
      </ProjectGate>
    </div>
  );
}

interface PlanStepDraft {
  tool: ResearchToolName;
  inputRef: string;
}

export function ResearchRequestCreatePage() {
  const { projectId = '', agentId = '' } = useParams();
  const { store } = useSession();
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const agentState = useAgent(projectId, agentId, store?.id);
  const base = `/lojista/projetos/${projectId}/agentes/${agentId}`;

  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small"><Link to={`${base}/pedidos`}>← Pedidos do agente</Link></p>
      <ProjectGate project={project} error={projectError} loading={projectLoading} onRetry={() => void loadProject()}>
        {(currentProject) => (
          <AgentGate
            agent={agentState.agent}
            error={agentState.error}
            loading={agentState.loading}
            onRetry={() => void agentState.load()}
            backTo={`/lojista/projetos/${projectId}/agentes`}
          >
            {(agent) => (
              <RequestCreateForm
                key={`${agent.id}:${agent.updatedAt}`}
                project={currentProject}
                agent={agent}
              />
            )}
          </AgentGate>
        )}
      </ProjectGate>
    </div>
  );
}

function RequestCreateForm({ project, agent }: { project: ResearchProject; agent: ResearchAgent }) {
  const { store } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const targetsState = useTargets(project.id, store?.id);
  const [steps, setSteps] = useState<PlanStepDraft[]>(() =>
    agent.tools.length ? [{ tool: agent.tools[0], inputRef: `project:${project.id}` }] : []);
  const [sending, setSending] = useState(false);
  const [confirmRejected, setConfirmRejected] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  // Uma chave por formulário: retentativa do mesmo envio reutiliza (replay
  // devolve o pedido existente); chave nova só num pedido novo.
  const idempotencyKey = useRef(newIdempotencyKey());
  const canWrite = canWriteResearch(store?.role);
  const base = `/lojista/projetos/${project.id}/agentes/${agent.id}`;
  const stateWarning = project.status === 'archived'
    ? 'O projeto está arquivado: o registro será rejeitado e o pedido rejeitado ficará na lista.'
    : project.status !== 'active'
      ? 'O projeto não está ativo: o registro será rejeitado e o pedido rejeitado ficará na lista.'
      : agent.status === 'archived'
        ? 'O agente está arquivado: o registro será rejeitado e o pedido rejeitado ficará na lista.'
        : agent.status !== 'active'
          ? 'O agente não está ativo: o registro será rejeitado e o pedido rejeitado ficará na lista.'
          : null;

  const setStep = (index: number, patch: Partial<PlanStepDraft>) =>
    setSteps((current) => current.map((step, i) => (i === index ? { ...step, ...patch } : step)));
  const move = (index: number, delta: -1 | 1) =>
    setSteps((current) => {
      const next = [...current];
      const target = index + delta;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canWrite || sending || !steps.length) return;
    // Envio sabidamente rejeitado exige confirmação explícita: o pedido
    // rejeitado fica registrado permanentemente na lista.
    if (stateWarning) { setConfirmRejected(true); return; }
    await send();
  };

  const send = async () => {
    if (!canWrite || sending || !steps.length) return;
    setConfirmRejected(false);
    setSending(true);
    setError(null);
    try {
      const request = await researchApi.createRequest(project.id, agent.id, {
        idempotencyKey: idempotencyKey.current,
        plan: steps.map((step, index) => ({ seq: index + 1, tool: step.tool, inputRef: step.inputRef })),
      });
      toast(
        request.status === 'rejected'
          ? 'Este envio já estava registrado como pedido rejeitado. Nada foi executado.'
          : 'Pedido manual registrado. Nada foi executado.',
        'success',
      );
      navigate(`${base}/pedidos/${request.id}`);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      if (presentation.kind === 'business-rejection' && presentation.request) {
        // 422: motivo só nesta resposta; detalhe mostra o banner uma vez.
        navigate(`${base}/pedidos/${presentation.request.id}`, {
          state: { rejectionReason: presentation.reasonCode },
        });
        return;
      }
      setError(presentation);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h1>Novo pedido manual</h1>
          <p className="muted">
            {project.name} · Projeto {RESEARCH_PROJECT_STATUS_LABEL[project.status].toLowerCase()} ·
            Agente {RESEARCH_AGENT_STATUS_LABEL[agent.status].toLowerCase()}
          </p>
        </div>
      </div>
      <div className="alert info" role="note">
        Isto registra um pedido manual com o plano declarado. Nada é executado nesta etapa.
        Os alvos do projeto são fotografados no registro e não mudam depois.
      </div>
      {stateWarning && <div className="alert" role="note">{stateWarning}</div>}
      {error && (
        <div className="alert" role="alert">
          <strong>{error.title}.</strong> {error.message}
          {error.retryable && ' Enviar de novo reutiliza o mesmo registro, sem duplicar.'}
        </div>
      )}

      {!agent.tools.length ? (
        <section className="card">
          <Empty
            icon="search"
            title="Agente sem ferramentas configuradas"
            text="O plano só pode declarar ferramentas habilitadas neste agente de pesquisa. Configure ao menos uma ferramenta do catálogo antes de registrar um pedido."
            action={canWrite ? (
              <Link to={base} className="btn btn-primary">Configurar agente de pesquisa</Link>
            ) : undefined}
          />
        </section>
      ) : (
        <form className="card col" style={{ gap: 14 }} onSubmit={submit} noValidate>
          <h2>Plano declarado (1 a {PLAN_MAX} passos)</h2>
          {steps.map((step, index) => (
            <fieldset
              key={index}
              className="col"
              style={{ gap: 10, border: '1px solid var(--line)', borderRadius: 12, margin: 0, padding: 12 }}
            >
              <legend style={{ fontWeight: 600, padding: '0 6px' }}>Passo {index + 1}</legend>
              <Field label={`Ferramenta do passo ${index + 1}`} hint={CATALOG_ONLY_LABEL}>
                <select
                  aria-label={`Ferramenta do passo ${index + 1}`}
                  value={step.tool}
                  disabled={!canWrite}
                  onChange={(event) => setStep(index, { tool: event.target.value as ResearchToolName })}
                >
                  {agent.tools.map((tool) => (
                    <option key={tool} value={tool}>
                      {RESEARCH_TOOL_LABEL[tool].name} ({tool})
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={`Referência do passo ${index + 1}`}>
                <select
                  aria-label={`Referência do passo ${index + 1}`}
                  value={step.inputRef}
                  disabled={!canWrite}
                  onChange={(event) => setStep(index, { inputRef: event.target.value })}
                >
                  <option value={`project:${project.id}`}>Projeto: {project.name}</option>
                  {targetsState.targets.map((target) => (
                    <option key={target.id} value={`target:${target.id}`}>
                      Alvo: {target.name}{target.enabled ? '' : ' (inativo)'}
                    </option>
                  ))}
                </select>
              </Field>
              {canWrite && (
                <div className="s-research-actions">
                  <button type="button" className="btn btn-ghost" disabled={index === 0} onClick={() => move(index, -1)}>
                    Subir passo {index + 1}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={index === steps.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    Descer passo {index + 1}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={steps.length === 1}
                    onClick={() => setSteps((current) => current.filter((_, i) => i !== index))}
                  >
                    Remover passo {index + 1}
                  </button>
                </div>
              )}
            </fieldset>
          ))}
          {targetsState.loading && <p className="muted">Carregando alvos do projeto…</p>}
          {targetsState.error && (
            <div className="alert" role="alert">
              <strong>{targetsState.error.title}.</strong> Não foi possível listar os alvos; a
              referência ao projeto continua disponível.{' '}
              {targetsState.error.retryable && (
                <button type="button" className="link-btn" onClick={() => void targetsState.load()}>
                  Tentar novamente
                </button>
              )}
            </div>
          )}
          {canWrite ? (
            <div className="s-research-actions">
              <button
                type="button"
                className="btn"
                disabled={steps.length >= PLAN_MAX}
                onClick={() => setSteps((current) => [
                  ...current,
                  { tool: agent.tools[0], inputRef: `project:${project.id}` },
                ])}
              >
                Adicionar passo
              </button>
              <button type="submit" className="btn btn-primary" disabled={sending || !steps.length}>
                {sending ? 'Enviando…' : 'Registrar pedido manual'}
              </button>
              <Link to={`${base}/pedidos`} className="btn btn-ghost">Voltar</Link>
            </div>
          ) : (
            <p className="muted">
              Seu papel nesta loja é de leitura. Gerente e proprietário registram pedidos manuais.
            </p>
          )}
        </form>
      )}
      {confirmRejected && stateWarning && (
        <Modal title="Registrar mesmo assim?" onClose={() => !sending && setConfirmRejected(false)}>
          <p>{stateWarning} O registro da rejeição é permanente e não pode ser apagado.</p>
          <div className="row" style={{ gap: 10, marginTop: 16, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" disabled={sending}
              onClick={() => setConfirmRejected(false)}>
              Voltar
            </button>
            <button type="button" className="btn btn-primary" disabled={sending}
              onClick={() => void send()}>
              {sending ? 'Enviando…' : 'Registrar e aceitar a rejeição'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

export function ResearchRequestDetailPage() {
  const { projectId = '', agentId = '', requestId = '' } = useParams();
  const { store } = useSession();
  const location = useLocation();
  const rejectionReason = (location.state as { rejectionReason?: ResearchRejectionReason } | null)
    ?.rejectionReason;
  const { project, error: projectError, loading: projectLoading, load: loadProject } =
    useProject(projectId, store?.id);
  const agentState = useAgent(projectId, agentId, store?.id);
  const [request, setRequest] = useState<ResearchRequest | null>(null);
  const [requestError, setRequestError] = useState<ResearchErrorPresentation | null>(null);
  const [requestLoading, setRequestLoading] = useState(true);
  const sequence = useRef(0);
  const storeId = store?.id;
  const base = `/lojista/projetos/${projectId}/agentes/${agentId}`;

  const loadRequest = useCallback(async () => {
    if (!storeId || !projectId || !agentId || !requestId) return;
    const id = ++sequence.current;
    setRequestLoading(true);
    try {
      const data = await researchApi.getRequest(projectId, agentId, requestId);
      if (id !== sequence.current) return;
      setRequest(data);
      setRequestError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setRequest(null);
      setRequestError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) setRequestLoading(false);
    }
  }, [storeId, projectId, agentId, requestId]);

  useEffect(() => {
    setRequest(null);
    setRequestError(null);
    void loadRequest();
  }, [loadRequest]);

  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small">
        <Link to={`${base}/pedidos`}>← Pedidos do agente</Link>
        {' · '}
        <Link to={base}>Agente de pesquisa</Link>
        {' · '}
        <Link to={`/lojista/projetos/${projectId}`}>Projeto</Link>
      </p>
      <ProjectGate project={project} error={projectError} loading={projectLoading} onRetry={() => void loadProject()}>
        {(currentProject) => (
          <AgentGate
            agent={agentState.agent}
            error={agentState.error}
            loading={agentState.loading}
            onRetry={() => void agentState.load()}
            backTo={`/lojista/projetos/${projectId}/agentes`}
          >
            {(agent) => {
              if (requestLoading && !request) {
                return (
                  <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando pedido">
                    <span className="sr" role="status">Carregando pedido…</span>
                  </div>
                );
              }
              if (requestError && !request) {
                return (
                  <section className="card" aria-label={requestError.title}>
                    <Empty
                      icon={requestError.kind === 'unavailable' ? 'info' : 'alert'}
                      title={requestError.title}
                      text={requestError.message}
                      action={requestError.retryable ? (
                        <button type="button" className="btn" onClick={() => void loadRequest()}>
                          Tentar novamente
                        </button>
                      ) : (
                        <Link to={`${base}/pedidos`} className="btn">Voltar para os pedidos</Link>
                      )}
                    />
                  </section>
                );
              }
              if (!request) return null;
              return (
                <RequestDetail
                  project={currentProject}
                  agent={agent}
                  request={request}
                  rejectionReason={rejectionReason}
                  onChanged={setRequest}
                />
              );
            }}
          </AgentGate>
        )}
      </ProjectGate>
    </div>
  );
}

type ConfirmAction = 'record' | 'withdraw';
const CONFIRM_TEXT: Record<ConfirmAction, { title: string; text: string; label: string }> = {
  record: {
    title: 'Confirmar no registro',
    text: 'Confirmar muda o estado do registro para “Confirmado no registro”. Nada é executado nesta etapa.',
    label: 'Confirmar no registro',
  },
  withdraw: {
    title: 'Retirar pedido',
    text: 'Retirar encerra este registro de intenção. O plano, a fotografia dos alvos e as anotações permanecem legíveis, sem novas anotações.',
    label: 'Retirar pedido',
  },
};

function referenceName(
  inputRef: string,
  project: ResearchProject,
  request: ResearchRequest,
): string {
  if (inputRef === `project:${project.id}`) return `Projeto: ${project.name}`;
  const targetId = inputRef.startsWith('target:') ? inputRef.slice('target:'.length) : null;
  const snapshot = targetId
    ? request.targetSnapshot.find((item) => item.targetId === targetId)
    : undefined;
  return snapshot ? `Alvo: ${snapshot.name}` : 'Alvo do projeto';
}

function RequestDetail({
  project, agent, request, rejectionReason, onChanged,
}: {
  project: ResearchProject;
  agent: ResearchAgent;
  request: ResearchRequest;
  rejectionReason?: ResearchRejectionReason;
  onChanged: (request: ResearchRequest) => void;
}) {
  const { store } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const canWrite = canWriteResearch(store?.role);
  const archived = project.status === 'archived' || agent.status === 'archived';

  const runConfirm = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = confirm === 'record'
        ? await researchApi.recordRequest(project.id, agent.id, request.id)
        : await researchApi.withdrawRequest(project.id, agent.id, request.id);
      toast(confirm === 'record' ? 'Pedido confirmado no registro.' : 'Pedido retirado.', 'success');
      onChanged(saved);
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

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h1>Pedido manual</h1>
          <p className="muted">
            {project.name} · Registrado em {dateTime(request.createdAt)}
          </p>
        </div>
        <Badge tone={requestStatusTone(request.status)}>
          {RESEARCH_REQUEST_STATUS_LABEL[request.status]}
        </Badge>
      </div>

      {request.status === 'rejected' && (
        <div className="alert" role="note">
          <strong>Pedido rejeitado.</strong>{' '}
          {rejectionReason
            ? RESEARCH_REJECTION_LABEL[rejectionReason]
            : 'O motivo da rejeição é mostrado somente na resposta do registro; aqui fica o estado rejeitado.'}
        </div>
      )}
      <div className="alert info" role="note">
        Registro de intenção com plano declarado. Nada foi executado e não há resultado,
        custo ou crédito de execução neste pedido.
      </div>
      {error && (
        <div className="alert" role="alert">
          <strong>{error.title}.</strong> {error.message}
        </div>
      )}

      <section className="card col" style={{ gap: 12 }} aria-label="Plano declarado">
        <h2>Plano declarado</h2>
        <ol className="s-research-list" style={{ listStyle: 'none' }}>
          {request.plan.map((step) => (
            <li key={step.seq} className="s-research-card">
              <p>
                <strong>Passo {step.seq}: {RESEARCH_TOOL_LABEL[step.tool].name}</strong>{' '}
                <span className="small faint">{step.tool}</span>{' '}
                <Badge tone="gray">{CATALOG_ONLY_LABEL}</Badge>
              </p>
              <p className="muted">Referência: {referenceName(step.inputRef, project, request)}</p>
            </li>
          ))}
        </ol>
        <details>
          <summary style={{ minHeight: 44, cursor: 'pointer', fontWeight: 600 }}>
            Fotografia dos alvos no registro ({request.targetSnapshot.length})
          </summary>
          {request.targetSnapshot.length ? (
            <ul className="s-research-list" style={{ marginTop: 12 }}>
              {request.targetSnapshot.map((snapshot) => (
                <li key={snapshot.targetId} className="card s-research-card">
                  <div className="row" style={{ justifyContent: 'space-between', gap: 10 }}>
                    <h3>{snapshot.name}</h3>
                    <Badge tone={snapshot.enabled ? 'green' : 'gray'}>
                      {snapshot.enabled ? 'Ativo' : 'Inativo'}
                    </Badge>
                  </div>
                  <p className="muted">{snapshotSummary(snapshot).join(' · ')}</p>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted" style={{ marginTop: 8 }}>
              Nenhum alvo cadastrado no projeto quando o pedido foi registrado.
            </p>
          )}
        </details>
        <p className="small faint">
          Criado em {dateTime(request.createdAt)} · Atualizado em {dateTime(request.updatedAt)}
        </p>
      </section>

      {(request.status === 'requested' || request.status === 'recorded') && (
        <section className="card col" style={{ gap: 12 }} aria-label="Estado do pedido">
          <h2>Estado do pedido</h2>
          {canWrite ? (
            <>
              <div className="s-research-actions">
                {request.status === 'requested' && !archived && (
                  <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('record')}>
                    Confirmar no registro
                  </button>
                )}
                <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('withdraw')}>
                  Retirar pedido
                </button>
              </div>
              {archived && request.status === 'requested' && (
                <p className="muted">
                  Projeto ou agente arquivado bloqueia confirmar; retirar continua possível.
                </p>
              )}
            </>
          ) : (
            <p className="muted">
              Seu papel nesta loja é de leitura. Gerente e proprietário confirmam e retiram pedidos.
            </p>
          )}
        </section>
      )}

      <Annotations project={project} agent={agent} request={request} />

      {confirm && (
        <Modal title={CONFIRM_TEXT[confirm].title} onClose={() => !busy && setConfirm(null)}>
          <p>{CONFIRM_TEXT[confirm].text}</p>
          <div className="row" style={{ gap: 10, marginTop: 16, justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setConfirm(null)}>
              Cancelar
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void runConfirm()}>
              {busy ? 'Enviando…' : CONFIRM_TEXT[confirm].label}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

type KindFilter = 'all' | ResearchAnnotationKind;
const KIND_FILTERS: { value: KindFilter; label: string }[] = [
  { value: 'all', label: 'Todas' },
  { value: 'note', label: 'Notas' },
  { value: 'reference', label: 'Referências' },
];

const REFERENCE_TYPE_LABEL = {
  project: 'Projeto',
  target: 'Alvo',
  agent: 'Agente de pesquisa',
  request: 'Pedido',
} as const;
type ReferenceType = keyof typeof REFERENCE_TYPE_LABEL;

function Annotations({
  project, agent, request,
}: {
  project: ResearchProject;
  agent: ResearchAgent;
  request: ResearchRequest;
}) {
  const { store } = useSession();
  const toast = useToast();
  const targetsState = useTargets(project.id, store?.id);
  const [items, setItems] = useState<ResearchAnnotation[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<KindFilter>('all');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [kind, setKind] = useState<ResearchAnnotationKind>('note');
  const [text, setText] = useState('');
  const [referenceType, setReferenceType] = useState<ReferenceType>('target');
  const [referenceId, setReferenceId] = useState('');
  const [label, setLabel] = useState('');
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<ResearchErrorPresentation | null>(null);
  const [touched, setTouched] = useState(false);
  const sequence = useRef(0);
  const storeId = store?.id;
  const canWrite = canWriteResearch(store?.role);
  const open = request.status === 'requested' || request.status === 'recorded';
  const archived = project.status === 'archived' || agent.status === 'archived';
  const canAnnotate = canWrite && open && !archived;

  const load = useCallback(async (nextPage: number, append: boolean, nextFilter: KindFilter) => {
    if (!storeId) return;
    const id = ++sequence.current;
    if (append) setLoadingMore(true); else setLoading(true);
    try {
      const data = await researchApi.listAnnotations(project.id, agent.id, request.id, {
        page: nextPage,
        kind: nextFilter === 'all' ? undefined : nextFilter,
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
  }, [storeId, project.id, agent.id, request.id]);

  useEffect(() => {
    setItems([]);
    setTotal(0);
    setPage(1);
    setError(null);
    void load(1, false, filter);
  }, [load, filter]);

  const referenceOptions: { id: string; label: string }[] =
    referenceType === 'project'
      ? [{ id: project.id, label: `Projeto: ${project.name}` }]
      : referenceType === 'agent'
        ? [{ id: agent.id, label: `Agente de pesquisa: ${truncateObjective(agent.objective, 80)}` }]
        : referenceType === 'request'
          ? [{ id: request.id, label: `Pedido de ${dateTime(request.createdAt)}` }]
          : targetsState.targets.map((target) => ({
            id: target.id,
            label: `Alvo: ${target.name}${target.enabled ? '' : ' (inativo)'}`,
          }));
  const effectiveReferenceId = referenceOptions.some((option) => option.id === referenceId)
    ? referenceId
    : referenceOptions[0]?.id ?? '';

  // Só a barreira de PII do servidor vira mensagem de dado pessoal; outra
  // validação de campo é mostrada como veio, sem presumir a causa.
  const friendlyFieldError = (message?: string) =>
    message && /pii/i.test(message)
      ? 'Não cole dados pessoais (e-mail, CPF, telefone).'
      : message;
  const textError = touched && kind === 'note' && !text.trim()
    ? 'Escreva a nota.'
    : text.trim().length > NOTE_MAX
      ? `Use até ${NOTE_MAX} caracteres.`
      : friendlyFieldError(formError?.fieldErrors.text?.[0]);
  const labelError = label.trim().length > LABEL_MAX
    ? `Use até ${LABEL_MAX} caracteres.`
    : friendlyFieldError(formError?.fieldErrors.label?.[0]);
  const clearFieldError = (field: 'text' | 'label') =>
    setFormError((current) => {
      if (!current || !(field in current.fieldErrors)) return current;
      const fieldErrors = { ...current.fieldErrors };
      delete fieldErrors[field];
      return { ...current, fieldErrors };
    });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!canAnnotate || sending) return;
    if (kind === 'note' && (!text.trim() || text.trim().length > NOTE_MAX)) return;
    if (kind === 'reference' && (!effectiveReferenceId || label.trim().length > LABEL_MAX)) return;
    setSending(true);
    setFormError(null);
    try {
      const created = await researchApi.createAnnotation(project.id, agent.id, request.id,
        kind === 'note'
          ? { kind: 'note', text: text.trim() }
          : {
            kind: 'reference',
            referenceType,
            referenceId: effectiveReferenceId,
            label: label.trim() || null,
          });
      toast('Anotação registrada.', 'success');
      setText('');
      setLabel('');
      setTouched(false);
      if (filter === 'all' || filter === created.kind) {
        setItems((current) => [created, ...current.filter((item) => item.id !== created.id)]);
        setTotal((current) => current + 1);
      }
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      const piiMessages = [
        ...(presentation.fieldErrors.text ?? []),
        ...(presentation.fieldErrors.label ?? []),
      ];
      setFormError(
        presentation.kind === 'validation' && piiMessages.some((item) => /pii/i.test(item))
          ? {
            ...presentation,
            message: 'Não cole dados pessoais (e-mail, CPF, telefone). Remova o dado pessoal e tente novamente.',
          }
          : presentation,
      );
    } finally {
      setSending(false);
    }
  };

  const annotationTitle = (annotation: ResearchAnnotation): string => {
    if (annotation.kind === 'note') return 'Nota';
    const payload = annotation.payload as { referenceType: ReferenceType; referenceId: string; label?: string };
    if (payload.label) return payload.label;
    if (payload.referenceType === 'project') return `Referência ao projeto ${project.name}`;
    if (payload.referenceType === 'agent') return 'Referência ao agente de pesquisa';
    if (payload.referenceType === 'request') return 'Referência a este pedido';
    const target = targetsState.targets.find((item) => item.id === payload.referenceId)
      ?? request.targetSnapshot.find((item) => item.targetId === payload.referenceId);
    return target ? `Referência ao alvo ${target.name}` : 'Referência a alvo do projeto';
  };

  return (
    <section className="card col" style={{ gap: 12 }} aria-label="Anotações do pedido">
      <div>
        <h2>Anotações ({total}{filter !== 'all' ? ' deste tipo' : ''})</h2>
        <p className="muted">
          Registro manual permanente: anotações não podem ser editadas nem apagadas.
          Corrija com uma nova anotação.
        </p>
      </div>
      <div className="row s-research-filter" style={{ gap: 8, flexWrap: 'wrap' }} role="group" aria-label="Filtrar anotações por tipo">
        {KIND_FILTERS.map((option) => (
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
        <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando anotações">
          <span className="sr" role="status">Carregando anotações…</span>
        </div>
      )}
      {error && !items.length && !loading && (
        <div className="alert" role="alert">
          <strong>{error.title}.</strong> {error.message}{' '}
          {error.retryable && (
            <button type="button" className="link-btn" onClick={() => void load(1, false, filter)}>
              Tentar novamente
            </button>
          )}
        </div>
      )}
      {!loading && !error && !items.length && (
        <p className="muted">
          {filter === 'all' ? 'Nenhuma anotação ainda.' : 'Nenhuma anotação deste tipo.'}
        </p>
      )}
      {items.length > 0 && (
        <ul className="s-research-list">
          {items.map((annotation) => (
            <li key={annotation.id} className="card s-research-card">
              <div className="row" style={{ justifyContent: 'space-between', gap: 10 }}>
                <h3 style={{ overflowWrap: 'anywhere' }}>{annotationTitle(annotation)}</h3>
                <Badge tone="gray">{annotation.kind === 'note' ? 'Nota' : 'Referência'}</Badge>
              </div>
              {annotation.kind === 'note' && (
                <p className="s-research-description">
                  {(annotation.payload as { text: string }).text}
                </p>
              )}
              <p className="small faint s-research-meta">{dateTime(annotation.createdAt)}</p>
            </li>
          ))}
        </ul>
      )}
      {items.length < total && (
        <div className="s-research-load-more">
          <button
            type="button"
            className="btn"
            disabled={loadingMore}
            onClick={() => void load(page + 1, true, filter)}
          >
            {loadingMore ? 'Carregando…' : 'Carregar mais anotações'}
          </button>
        </div>
      )}

      {canAnnotate ? (
        <form className="col" style={{ gap: 12 }} onSubmit={submit} noValidate>
          <h3>Nova anotação</h3>
          <div className="alert" role="note">
            Não cole dados pessoais (e-mail, CPF, telefone). Anotações não podem ser editadas
            nem apagadas — corrija com uma nova anotação.
          </div>
          {formError && (
            <div className="alert" role="alert">
              <strong>{formError.title}.</strong> {formError.message}
            </div>
          )}
          <Field label="Tipo de anotação">
            <select
              aria-label="Tipo de anotação"
              value={kind}
              onChange={(event) => setKind(event.target.value as ResearchAnnotationKind)}
            >
              <option value="note">Nota</option>
              <option value="reference">Referência</option>
            </select>
          </Field>
          {kind === 'note' ? (
            <Field
              label="Texto da nota"
              error={textError}
              hint={`${text.trim().length}/${NOTE_MAX} caracteres, sem dados pessoais.`}
            >
              <textarea
                aria-label="Texto da nota"
                value={text}
                maxLength={NOTE_MAX + 20}
                rows={4}
                aria-invalid={!!textError}
                onChange={(event) => { setText(event.target.value); clearFieldError('text'); }}
                placeholder="Contexto registrado manualmente para revisão"
              />
            </Field>
          ) : (
            <>
              <Field label="Tipo de referência">
                <select
                  aria-label="Tipo de referência"
                  value={referenceType}
                  onChange={(event) => {
                    setReferenceType(event.target.value as ReferenceType);
                    setReferenceId('');
                  }}
                >
                  {(Object.keys(REFERENCE_TYPE_LABEL) as ReferenceType[]).map((type) => (
                    <option key={type} value={type}>{REFERENCE_TYPE_LABEL[type]}</option>
                  ))}
                </select>
              </Field>
              <Field label="Item referenciado" hint="Escolha dentro deste projeto; nada é copiado do item.">
                <select
                  aria-label="Item referenciado"
                  value={effectiveReferenceId}
                  onChange={(event) => setReferenceId(event.target.value)}
                >
                  {referenceOptions.map((option) => (
                    <option key={option.id} value={option.id}>{option.label}</option>
                  ))}
                </select>
              </Field>
              {referenceType === 'target' && targetsState.loading && (
                <p className="muted">Carregando alvos do projeto…</p>
              )}
              {referenceType === 'target' && targetsState.error && (
                <div className="alert" role="alert">
                  <strong>{targetsState.error.title}.</strong> Não foi possível listar os alvos
                  do projeto.{' '}
                  {targetsState.error.retryable && (
                    <button type="button" className="link-btn" onClick={() => void targetsState.load()}>
                      Tentar novamente
                    </button>
                  )}
                </div>
              )}
              {referenceType === 'target' && !targetsState.loading && !targetsState.error
                && !targetsState.targets.length && (
                <p className="muted">Nenhum alvo cadastrado neste projeto para referenciar.</p>
              )}
              <Field label="Rótulo (opcional)" error={labelError} hint={`Até ${LABEL_MAX} caracteres, sem dados pessoais.`}>
                <input
                  aria-label="Rótulo (opcional)"
                  value={label}
                  maxLength={LABEL_MAX + 20}
                  aria-invalid={!!labelError}
                  onChange={(event) => { setLabel(event.target.value); clearFieldError('label'); }}
                  placeholder="Ex.: alvo principal"
                />
              </Field>
            </>
          )}
          <div className="s-research-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={sending || (kind === 'reference' && !effectiveReferenceId)}
            >
              {sending ? 'Enviando…' : 'Registrar anotação'}
            </button>
          </div>
        </form>
      ) : (
        <p className="muted">
          {!canWrite
            ? 'Seu papel nesta loja é de leitura. Gerente e proprietário anotam em pedidos abertos.'
            : !open
              ? 'Pedido retirado ou rejeitado não aceita novas anotações; o histórico permanece legível.'
              : 'Projeto ou agente arquivado não aceita novas anotações; o histórico permanece legível.'}
        </p>
      )}
    </section>
  );
}
