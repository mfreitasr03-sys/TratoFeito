import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Badge, Empty, Field, Modal, Spinner, useToast } from '../../components/ui';
import { L, dateTime } from '../../lib/format';
import {
  RESEARCH_PROJECT_STATUS_LABEL,
  canWriteResearch,
  researchApi,
  researchErrorPresentation,
  type ResearchErrorPresentation,
  type ResearchProject,
  type ResearchProjectStatus,
} from '../../lib/research';
import { useSession } from '../../lib/session';

const PAGE_SIZE = 20;
const NAME_MAX = 120;
const DESCRIPTION_MAX = 2000;

export const researchProjectStatusTone = (status: ResearchProjectStatus) =>
  status === 'active'
    ? 'green'
    : status === 'paused'
      ? 'amber'
      : status === 'archived'
        ? 'gray'
        : '' as const;

type StatusFilter = ResearchProjectStatus | 'all';

const FILTERS: { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'Todos' },
  { id: 'draft', label: 'Rascunho' },
  { id: 'active', label: 'Ativo' },
  { id: 'paused', label: 'Pausado' },
  { id: 'archived', label: 'Arquivado' },
];

interface FailedLoad {
  page: number;
  append: boolean;
}

/**
 * Fatia 1 da interface B1: lista com filtro, criação e caminho para o
 * detalhe. Menu continua oculto até o G-C.11 (I5); nada aqui executa.
 * Paginação com semântica única: "Carregar mais" acrescenta páginas.
 */
export default function ResearchProjects() {
  const { store } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const [items, setItems] = useState<ResearchProject[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [failedLoad, setFailedLoad] = useState<FailedLoad | null>(null);
  const [creating, setCreating] = useState(false);
  const sequence = useRef(0);
  const storeId = store?.id;
  const canWrite = canWriteResearch(store?.role);

  const load = useCallback(async (nextPage: number, append = false, status: StatusFilter = filter) => {
    if (!storeId) return;
    const id = ++sequence.current;
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const data = await researchApi.listProjects({
        page: nextPage,
        pageSize: PAGE_SIZE,
        status: status === 'all' ? undefined : status,
      });
      if (id !== sequence.current) return;
      setItems((current) => {
        if (!append) return data.items;
        const known = new Set(current.map((project) => project.id));
        return [...current, ...data.items.filter((project) => !known.has(project.id))];
      });
      setTotal(data.total);
      setPage(data.page);
      setError(null);
      setFailedLoad(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setError(researchErrorPresentation(caught));
      setFailedLoad({ page: nextPage, append });
    } finally {
      if (id === sequence.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [storeId, filter]);

  useEffect(() => {
    setItems([]);
    setTotal(0);
    setPage(1);
    setError(null);
    setFailedLoad(null);
    void load(1, false, filter);
    // Troca de loja ou de filtro recarrega do zero, sem misturar contextos.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storeId, filter]);

  const retry = () => {
    if (failedLoad) void load(failedLoad.page, failedLoad.append);
    else void load(page);
  };

  const hasMore = items.length < total;
  const busy = loading || loadingMore;

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h1>Projetos de pesquisa</h1>
          <p className="muted">
            {store ? `${store.name} · ${L.role[store.role]}` : 'Área do lojista'}
            {total > 0 ? ` · ${total} projeto(s)` : ''}
          </p>
        </div>
        <div className="row" style={{ gap: 10 }}>
          {loading && items.length > 0 && <Spinner />}
          {canWrite && (
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
              Novo projeto
            </button>
          )}
        </div>
      </div>

      <div className="alert info" role="note">
        Cadastro e configuração de projetos de pesquisa. Pedidos são registros manuais de intenção;
        nada é executado nesta etapa.
        {' '}
        {canWrite
          ? 'Seu papel permite cadastrar e editar projetos.'
          : 'Seu papel permite leitura nesta área.'}
      </div>

      <div className="row wrap s-research-filter" role="group" aria-label="Filtrar projetos por status" style={{ gap: 8 }}>
        {FILTERS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`chip ${filter === item.id ? 'on' : ''}`}
            aria-pressed={filter === item.id}
            onClick={() => setFilter(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {loading && items.length === 0 && (
        <div className="s-research-list" aria-busy="true" aria-label="Carregando projetos de pesquisa">
          {[0, 1, 2].map((item) => (
            <div key={item} className="card s-research-skeleton skeleton" aria-hidden="true" />
          ))}
          <span className="sr" role="status">Carregando projetos de pesquisa…</span>
        </div>
      )}

      {error && items.length === 0 && !loading && (
        <section className="card" aria-label={error.title}>
          <Empty
            icon={error.kind === 'unavailable' ? 'info' : 'alert'}
            title={error.title}
            text={error.message}
            action={error.retryable ? (
              <button type="button" className="btn" onClick={retry} disabled={busy}>
                Tentar novamente
              </button>
            ) : undefined}
          />
        </section>
      )}

      {!loading && !error && total === 0 && (
        <section className="card" aria-label="Nenhum projeto de pesquisa">
          <Empty
            icon="search"
            title={filter === 'all' ? 'Nenhum projeto ainda' : 'Nenhum projeto neste status'}
            text={filter === 'all'
              ? 'Um projeto organiza alvos e configurações de pesquisa.'
              : 'Nenhum projeto cadastrado está neste status nesta loja.'}
            action={canWrite && filter === 'all' ? (
              <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
                Novo projeto
              </button>
            ) : undefined}
          />
        </section>
      )}

      {items.length > 0 && (
        <>
          <ul className="s-research-list" aria-busy={busy}>
            {items.map((project) => (
              <li key={project.id} className="card s-research-card">
                <div className="row between" style={{ alignItems: 'flex-start' }}>
                  <h2 className="grow" style={{ overflowWrap: 'anywhere' }}>
                    <Link to={`/lojista/projetos/${project.id}`}>{project.name}</Link>
                  </h2>
                  <Badge tone={researchProjectStatusTone(project.status)}>
                    {RESEARCH_PROJECT_STATUS_LABEL[project.status]}
                  </Badge>
                </div>
                {project.description
                  ? <p className="muted s-research-description">{project.description}</p>
                  : <p className="muted">Sem descrição cadastrada.</p>}
                <p className="small faint s-research-meta">
                  Criado em {dateTime(project.createdAt)} · Atualizado em {dateTime(project.updatedAt)}
                </p>
              </li>
            ))}
          </ul>

          {error && (
            <div className="alert" role="alert">
              <strong>{error.title}.</strong> {error.message}
              {error.retryable && (
                <>
                  {' '}
                  <button type="button" className="link-btn" onClick={retry} disabled={busy}>
                    Tentar novamente
                  </button>
                </>
              )}
            </div>
          )}

          {hasMore && (
            <div className="s-research-load-more">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void load(page + 1, true)}
              >
                {loadingMore ? 'Carregando…' : 'Carregar mais'}
              </button>
            </div>
          )}
        </>
      )}

      {creating && (
        <CreateProjectModal
          onClose={() => setCreating(false)}
          onCreated={(project) => {
            setCreating(false);
            toast('Projeto cadastrado como rascunho.', 'success');
            navigate(`/lojista/projetos/${project.id}`);
          }}
        />
      )}
    </div>
  );
}

function CreateProjectModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (project: ResearchProject) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const nameError = error?.fieldErrors.name?.[0]
    ?? (name.trim().length > NAME_MAX ? `Use até ${NAME_MAX} caracteres.` : undefined);
  const descriptionError = error?.fieldErrors.description?.[0]
    ?? (description.trim().length > DESCRIPTION_MAX
      ? `Use até ${DESCRIPTION_MAX} caracteres.`
      : undefined);
  const valid = name.trim().length >= 1 && !nameError && !descriptionError;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || sending) return;
    setSending(true);
    setError(null);
    try {
      const project = await researchApi.createProject({
        name: name.trim(),
        description: description.trim() ? description.trim() : null,
      });
      onCreated(project);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      setError(presentation);
      if (presentation.fieldErrors.name) nameRef.current?.focus();
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal title="Novo projeto de pesquisa" onClose={() => !sending && onClose()}>
      <form onSubmit={submit} noValidate>
        <p className="muted">
          O projeto nasce como rascunho. Cadastrar não executa nada: alvos, agentes de pesquisa
          e pedidos são configurados depois, em registro manual.
        </p>
        {error && (
          <div className="alert" role="alert" style={{ marginBottom: 12 }}>
            <strong>{error.title}.</strong> {error.message}
          </div>
        )}
        <Field label="Nome do projeto" error={nameError} hint={`${name.trim().length}/${NAME_MAX} caracteres`}>
          <input
            ref={nameRef}
            value={name}
            maxLength={NAME_MAX + 20}
            onChange={(event) => { setName(event.target.value); setError((c) => c ? { ...c, fieldErrors: { ...c.fieldErrors, name: [] } } : c); }}
            aria-invalid={!!nameError}
            autoFocus
            placeholder="Ex.: SUVs seminovos na região"
          />
        </Field>
        <Field
          label="Descrição (opcional)"
          error={descriptionError}
          hint={`${description.trim().length}/${DESCRIPTION_MAX} caracteres`}
        >
          <textarea
            value={description}
            rows={4}
            onChange={(event) => { setDescription(event.target.value); setError((c) => c ? { ...c, fieldErrors: { ...c.fieldErrors, description: [] } } : c); }}
            aria-invalid={!!descriptionError}
            placeholder="O que este projeto organiza?"
          />
        </Field>
        <div className="row" style={{ gap: 10, marginTop: 8, justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={sending}>
            Cancelar
          </button>
          <button type="submit" className="btn btn-primary" disabled={!valid || sending}>
            {sending ? 'Cadastrando…' : 'Cadastrar projeto'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Rotas mais profundas que o detalhe do projeto (alvos/agentes/pedidos/
 * anotações) só entram nas fatias próprias; aqui não há ação nem promessa.
 */
export function ResearchProjectsPlaceholder() {
  return (
    <section className="card" aria-label="Parte ainda não disponível">
      <Empty
        icon="info"
        title="Esta parte ainda não está disponível"
        text="Agentes de pesquisa, pedidos e anotações entram em fatias próprias, sem execução nesta etapa."
        action={(
          <Link to="/lojista/projetos" className="btn">
            Voltar para a lista
          </Link>
        )}
      />
    </section>
  );
}
