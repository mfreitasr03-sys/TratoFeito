import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Empty } from '../../components/ui';
import {
  researchApi,
  researchErrorPresentation,
  type ResearchErrorPresentation,
  type ResearchProject,
} from '../../lib/research';

/** Projeto pai das telas de alvos/agentes, com guarda de sequência e troca de loja. */
export function useResearchProject(projectId: string, storeId: string | undefined) {
  const [project, setProject] = useState<ResearchProject | null>(null);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    if (!storeId || !projectId) return;
    const id = ++sequence.current;
    setLoading(true);
    try {
      const data = await researchApi.getProject(projectId);
      if (id !== sequence.current) return;
      setProject(data);
      setError(null);
    } catch (caught) {
      if (id !== sequence.current) return;
      setProject(null);
      setError(researchErrorPresentation(caught));
    } finally {
      if (id === sequence.current) setLoading(false);
    }
  }, [storeId, projectId]);
  useEffect(() => {
    setProject(null);
    setError(null);
    void load();
  }, [load]);
  return { project, error, loading, load };
}

export function ResearchProjectGate({
  project, error, loading, onRetry, children,
}: {
  project: ResearchProject | null;
  error: ResearchErrorPresentation | null;
  loading: boolean;
  onRetry: () => void;
  children: (project: ResearchProject) => ReactNode;
}) {
  if (loading && !project) {
    return (
      <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando projeto">
        <span className="sr" role="status">Carregando projeto…</span>
      </div>
    );
  }
  if (error && !project) {
    return (
      <section className="card" aria-label={error.title}>
        <Empty
          icon={error.kind === 'unavailable' ? 'info' : 'alert'}
          title={error.title}
          text={error.message}
          action={error.retryable ? (
            <button type="button" className="btn" onClick={onRetry}>Tentar novamente</button>
          ) : (
            <Link to="/lojista/projetos" className="btn">Voltar para a lista</Link>
          )}
        />
      </section>
    );
  }
  return project ? <>{children(project)}</> : null;
}

