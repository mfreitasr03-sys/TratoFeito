import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Badge, Empty, Field, Modal, Spinner, useToast } from '../../components/ui';
import { L, dateTime } from '../../lib/format';
import {
  RESEARCH_PROJECT_STATUS_LABEL,
  canAdminResearch,
  canWriteResearch,
  researchApi,
  researchErrorPresentation,
  type ResearchErrorPresentation,
  type ResearchProject,
  type ResearchProjectStatus,
} from '../../lib/research';
import { useSession } from '../../lib/session';
import { researchProjectStatusTone } from './ResearchProjects';

const NAME_MAX = 120;
const DESCRIPTION_MAX = 2000;

type ConfirmAction =
  | { kind: 'status'; status: Exclude<ResearchProjectStatus, 'archived'>; label: string; text: string }
  | { kind: 'archive' }
  | { kind: 'delete' };

const STATUS_ACTIONS: Partial<Record<ResearchProjectStatus, ConfirmAction[]>> = {
  draft: [{
    kind: 'status',
    status: 'active',
    label: 'Ativar projeto',
    text: 'Projeto ativo aceita o registro de pedidos manuais novos. Nada é executado: ativar só muda o estado do cadastro.',
  }],
  active: [
    {
      kind: 'status',
      status: 'paused',
      label: 'Pausar projeto',
      text: 'Projeto pausado rejeita pedidos manuais novos com motivo registrado. O cadastro e o histórico permanecem.',
    },
    {
      kind: 'status',
      status: 'draft',
      label: 'Voltar para rascunho',
      text: 'Projeto em rascunho rejeita pedidos manuais novos com motivo registrado. O cadastro e o histórico permanecem.',
    },
  ],
  paused: [{
    kind: 'status',
    status: 'active',
    label: 'Retomar projeto',
    text: 'Projeto ativo volta a aceitar o registro de pedidos manuais novos. Nada é executado: retomar só muda o estado do cadastro.',
  }],
};

/**
 * Fatia 1 da interface B1: detalhe do projeto com edição, transições de
 * status, arquivamento (owner) e exclusão somente de projeto vazio (owner).
 * Alvos e agentes nas fatias 2–3; pedidos/anotações na fatia 4.
 */
export default function ResearchProjectDetail() {
  const { projectId = '' } = useParams();
  const { store } = useSession();
  const navigate = useNavigate();
  const toast = useToast();
  const [project, setProject] = useState<ResearchProject | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);
  const [actionError, setActionError] = useState<ResearchErrorPresentation | null>(null);
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const storeId = store?.id;
  const canWrite = canWriteResearch(store?.role);
  const canAdmin = canAdminResearch(store?.role);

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
    setActionError(null);
    setConfirm(null);
    void load();
  }, [load]);

  const runConfirm = async () => {
    if (!confirm || !project || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      if (confirm.kind === 'status') {
        const updated = await researchApi.updateProject(project.id, { status: confirm.status });
        setProject(updated);
        toast(`Projeto agora está: ${RESEARCH_PROJECT_STATUS_LABEL[updated.status]}.`, 'success');
      } else if (confirm.kind === 'archive') {
        const updated = await researchApi.archiveProject(project.id);
        setProject(updated);
        toast('Projeto arquivado. O histórico permanece legível.', 'success');
      } else {
        await researchApi.deleteProject(project.id);
        toast('Projeto vazio excluído.', 'success');
        navigate('/lojista/projetos');
        return;
      }
      setConfirm(null);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      if (confirm.kind === 'delete' && presentation.kind === 'conflict') {
        setActionError({
          ...presentation,
          title: 'Projeto com conteúdo cadastrado',
          message: 'Este projeto tem alvos, agentes, pedidos ou anotações e não pode ser excluído. Arquive o projeto para encerrá-lo mantendo o histórico.',
        });
      } else {
        setActionError(presentation);
        // Transição incompatível: recarrega o estado atual do servidor.
        if (presentation.kind === 'conflict') void load();
      }
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="col" style={{ gap: 16 }}>
      <p className="small">
        <Link to="/lojista/projetos">← Projetos de pesquisa</Link>
      </p>

      {loading && !project && (
        <div className="card s-research-skeleton skeleton" aria-busy="true" aria-label="Carregando projeto">
          <span className="sr" role="status">Carregando projeto…</span>
        </div>
      )}

      {error && !project && !loading && (
        <section className="card" aria-label={error.title}>
          <Empty
            icon={error.kind === 'unavailable' ? 'info' : 'alert'}
            title={error.title}
            text={error.message}
            action={error.retryable ? (
              <button type="button" className="btn" onClick={() => void load()}>
                Tentar novamente
              </button>
            ) : (
              <Link to="/lojista/projetos" className="btn">Voltar para a lista</Link>
            )}
          />
        </section>
      )}

      {project && (
        <>
          <div className="page-head" style={{ marginBottom: 0 }}>
            <div>
              <h1 style={{ overflowWrap: 'anywhere' }}>{project.name}</h1>
              <p className="muted">
                {store ? `${store.name} · ${L.role[store.role]}` : 'Área do lojista'}
              </p>
            </div>
            <div className="row" style={{ gap: 10 }}>
              {loading && <Spinner />}
              <Badge tone={researchProjectStatusTone(project.status)}>
                {RESEARCH_PROJECT_STATUS_LABEL[project.status]}
              </Badge>
            </div>
          </div>

          <div className="alert info" role="note">
            {project.status === 'archived'
              ? 'Projeto arquivado: somente leitura. Pedidos abertos foram retirados no arquivamento e o histórico permanece legível.'
              : 'Cadastro e configuração de projeto de pesquisa. Nada é executado nesta etapa; pedidos são registros manuais de intenção.'}
          </div>

          {actionError && (
            <div className="alert" role="alert">
              <strong>{actionError.title}.</strong> {actionError.message}
            </div>
          )}

          <section className="card col" style={{ gap: 12 }} aria-label="Dados do projeto">
            {project.description
              ? <p className="s-research-description">{project.description}</p>
              : <p className="muted">Sem descrição cadastrada.</p>}
            <p className="small faint">
              Criado em {dateTime(project.createdAt)} · Atualizado em {dateTime(project.updatedAt)}
            </p>
            <div className="s-research-actions">
              <Link to={`/lojista/projetos/${project.id}/alvos`} className="btn">Alvos do projeto</Link>
              <Link to={`/lojista/projetos/${project.id}/agentes`} className="btn">Agentes de pesquisa</Link>
            </div>
            <p className="muted">
              Pedidos e anotações entram nas fatias seguintes desta área.
            </p>
          </section>

          {canWrite && project.status !== 'archived' && (
            <EditProjectForm
              key={`${project.id}:${project.updatedAt}`}
              project={project}
              onSaved={(updated) => {
                setProject(updated);
                setActionError(null);
                toast('Projeto atualizado.', 'success');
              }}
              onError={setActionError}
            />
          )}

          {canWrite && project.status !== 'archived' && (
            <section className="card col" style={{ gap: 12 }} aria-label="Estado do projeto">
              <h2>Estado do projeto</h2>
              <p className="muted">
                Somente projeto ativo aceita o registro de pedidos manuais novos. Mudar o estado
                não executa nada.
              </p>
              <div className="s-research-actions">
                {(STATUS_ACTIONS[project.status] ?? []).map((action) => (
                  action.kind === 'status' && (
                    <button
                      key={action.status}
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => setConfirm(action)}
                    >
                      {action.label}
                    </button>
                  )
                ))}
              </div>
            </section>
          )}

          {canWrite && (
            <section className="card col" style={{ gap: 12 }} aria-label="Encerrar projeto">
              <h2>Encerrar</h2>
              {canAdmin ? (
                <>
                  <p className="muted">
                    Arquivar é terminal e mantém o histórico. Excluir só é possível para projeto
                    vazio, sem alvos, agentes, pedidos ou anotações.
                  </p>
                  <div className="s-research-actions">
                    {project.status !== 'archived' && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => setConfirm({ kind: 'archive' })}
                      >
                        Arquivar projeto
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-red"
                      disabled={busy}
                      onClick={() => setConfirm({ kind: 'delete' })}
                    >
                      Excluir projeto vazio
                    </button>
                  </div>
                </>
              ) : (
                <p className="muted">Somente o proprietário pode arquivar ou excluir este projeto.</p>
              )}
            </section>
          )}
        </>
      )}

      {confirm && project && (
        <Modal
          title={
            confirm.kind === 'archive'
              ? 'Arquivar projeto'
              : confirm.kind === 'delete'
                ? 'Excluir projeto vazio'
                : confirm.label
          }
          onClose={() => !busy && setConfirm(null)}
        >
          <p>
            {confirm.kind === 'archive' && (
              <>
                Arquivar <strong>{project.name}</strong> é terminal: o projeto fica somente
                leitura, pedidos abertos são retirados e nenhum pedido ou anotação nova é aceito.
                O histórico permanece legível. Não há retorno do arquivamento.
              </>
            )}
            {confirm.kind === 'delete' && (
              <>
                Excluir <strong>{project.name}</strong> só funciona se o projeto estiver vazio,
                sem alvos, agentes, pedidos ou anotações. Se houver conteúdo cadastrado, a
                exclusão é recusada e o caminho é arquivar.
              </>
            )}
            {confirm.kind === 'status' && confirm.text}
          </p>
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
              className={`btn ${confirm.kind === 'delete' ? 'btn-red' : 'btn-primary'}`}
              disabled={busy}
              onClick={() => void runConfirm()}
            >
              {busy
                ? 'Enviando…'
                : confirm.kind === 'archive'
                  ? 'Arquivar'
                  : confirm.kind === 'delete'
                    ? 'Excluir'
                    : 'Confirmar'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function EditProjectForm({
  project,
  onSaved,
  onError,
}: {
  project: ResearchProject;
  onSaved: (project: ResearchProject) => void;
  onError: (error: ResearchErrorPresentation) => void;
}) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ResearchErrorPresentation | null>(null);

  const nameError = error?.fieldErrors.name?.[0]
    ?? (name.trim().length > NAME_MAX ? `Use até ${NAME_MAX} caracteres.` : undefined);
  const descriptionError = error?.fieldErrors.description?.[0]
    ?? (description.trim().length > DESCRIPTION_MAX
      ? `Use até ${DESCRIPTION_MAX} caracteres.`
      : undefined);
  const changed = name.trim() !== project.name
    || (description.trim() || null) !== project.description;
  const valid = name.trim().length >= 1 && !nameError && !descriptionError;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || !changed || sending) return;
    setSending(true);
    setError(null);
    try {
      const updated = await researchApi.updateProject(project.id, {
        name: name.trim(),
        description: description.trim() ? description.trim() : null,
      });
      onSaved(updated);
    } catch (caught) {
      const presentation = researchErrorPresentation(caught);
      setError(presentation);
      onError(presentation);
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="card" aria-label="Editar projeto">
      <h2 style={{ marginBottom: 12 }}>Editar cadastro</h2>
      <form onSubmit={submit} noValidate>
        {error && (
          <div className="alert" role="alert" style={{ marginBottom: 12 }}>
            <strong>{error.title}.</strong> {error.message}
          </div>
        )}
        <Field label="Nome do projeto" error={nameError} hint={`${name.trim().length}/${NAME_MAX} caracteres`}>
          <input
            value={name}
            maxLength={NAME_MAX + 20}
            onChange={(event) => { setName(event.target.value); setError((c) => c ? { ...c, fieldErrors: { ...c.fieldErrors, name: [] } } : c); }}
            aria-invalid={!!nameError}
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
          />
        </Field>
        <div className="row" style={{ gap: 10, marginTop: 8, justifyContent: 'flex-end' }}>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!valid || !changed || sending}
          >
            {sending ? 'Salvando…' : 'Salvar alterações'}
          </button>
        </div>
      </form>
    </section>
  );
}
