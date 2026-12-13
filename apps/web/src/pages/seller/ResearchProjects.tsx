import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Empty, Spinner } from '../../components/ui';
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

const statusTone = (status: ResearchProjectStatus) =>
  status === 'active'
    ? 'green'
    : status === 'paused'
      ? 'amber'
      : status === 'archived'
        ? 'gray'
        : '' as const;

interface FailedLoad {
  page: number;
  append: boolean;
}

/**
 * Fatia 0 da interface B1: prova somente leitura do caminho
 * rota → sessão/loja → cliente tipado → API `/research/projects`.
 * Criação/edição e demais telas pertencem às fatias seguintes.
 */
export default function ResearchProjects() {
  const { store } = useSession();
  const [items, setItems] = useState<ResearchProject[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [failedLoad, setFailedLoad] = useState<FailedLoad | null>(null);
  const sequence = useRef(0);
  const storeId = store?.id;

  const load = useCallback(async (nextPage: number, append = false) => {
    if (!storeId) return;
    const id = ++sequence.current;
    if (append) setLoadingMore(true);
    else setLoading(true);
    try {
      const data = await researchApi.listProjects({ page: nextPage, pageSize: PAGE_SIZE });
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
  }, [storeId]);

  useEffect(() => {
    setItems([]);
    setTotal(0);
    setPage(1);
    setError(null);
    setFailedLoad(null);
    void load(1);
  }, [load]);

  const retry = () => {
    if (failedLoad) void load(failedLoad.page, failedLoad.append);
    else void load(page);
  };

  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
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
        {loading && items.length > 0 && <Spinner />}
      </div>

      <div className="alert info" role="note">
        Cadastro e configuração de projetos de pesquisa. Pedidos são registros manuais de intenção;
        nada é executado nesta etapa. Nesta fundação, a lista é somente leitura.
        {' '}
        {canWriteResearch(store?.role)
          ? 'Seu papel permite escrita nas telas seguintes.'
          : 'Seu papel permite leitura nesta área.'}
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
            action={(
              <button type="button" className="btn" onClick={retry} disabled={busy}>
                Tentar novamente
              </button>
            )}
          />
        </section>
      )}

      {!loading && !error && total === 0 && (
        <section className="card" aria-label="Nenhum projeto de pesquisa">
          <Empty
            icon="search"
            title="Nenhum projeto ainda"
            text="Um projeto organiza alvos e configurações de pesquisa. O cadastro entra na fatia seguinte."
          />
        </section>
      )}

      {items.length > 0 && (
        <>
          <ul className="s-research-list" aria-busy={busy}>
            {items.map((project) => (
              <li key={project.id} className="card s-research-card">
                <div className="row between" style={{ alignItems: 'flex-start' }}>
                  <h2 className="grow" style={{ overflowWrap: 'anywhere' }}>{project.name}</h2>
                  <Badge tone={statusTone(project.status)}>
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
              <strong>{error.title}.</strong> {error.message}{' '}
              <button type="button" className="link-btn" onClick={retry} disabled={busy}>
                Tentar novamente
              </button>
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

          {pages > 1 && (
            <nav className="s-research-pager" aria-label="Paginação de projetos de pesquisa">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy || page <= 1}
                onClick={() => void load(page - 1)}
              >
                Anterior
              </button>
              <span className="small muted">Página {page} de {pages}</span>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy || page >= pages}
                onClick={() => void load(page + 1)}
              >
                Próxima
              </button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Rotas filhas reservadas pela fundação. As telas de detalhe/alvos/agentes/
 * pedidos/anotações só entram nas fatias próprias; aqui não há ação nem
 * promessa de execução.
 */
export function ResearchProjectsPlaceholder() {
  return (
    <section className="card" aria-label="Parte ainda não disponível">
      <Empty
        icon="info"
        title="Esta parte ainda não está disponível"
        text="A fundação de Projetos de pesquisa está pronta. As telas seguintes entram em fatias próprias, sem execução nesta etapa."
        action={(
          <Link to="/lojista/projetos" className="btn">
            Voltar para a lista
          </Link>
        )}
      />
    </section>
  );
}
