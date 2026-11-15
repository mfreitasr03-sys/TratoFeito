import { useState } from 'react';
import { Badge, Empty, ErrorBox, PageLoading, Pager, useDebounced, useFetch } from '../../components/ui';
import { dateShort } from '../../lib/format';
import { useSession } from '../../lib/session';
import { ActionModal, SEARCH } from './_kit';

interface U { id: string; name: string; email: string; status: string; isPlatformAdmin: boolean; stores: number; createdAt: string }
const PS = 30;

export default function Users() {
  const { me } = useSession();
  const [q, setQ] = useState(''); const [status, setStatus] = useState(''); const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const { data, loading, error, reload } = useFetch<{ total: number; items: U[] }>('/admin/users', { q: dq, status, page, pageSize: PS });
  const [act, setAct] = useState<U | null>(null);

  return (
    <div>
      <div className="page-head"><div><h1>Usuários</h1><p className="muted small">{data ? `${data.total} conta(s)` : ' '}</p></div></div>
      <div className="a-toolbar">
        {SEARCH(q, (v) => { setQ(v); setPage(1); }, 'Buscar por nome ou e-mail')}
        <select className="select" aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Todos os status</option><option value="active">Ativos</option><option value="blocked">Bloqueados</option>
        </select>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data ? <PageLoading /> : data && (data.items.length ? (
        <div className="card flush a-list">
          {data.items.map((u) => (
            <div className="a-row" key={u.id}>
              <div className="a-main"><b>{u.name}</b><span className="small muted">{u.email}</span></div>
              <div className="a-actions">
                {u.id !== me?.user.id && (u.status === 'blocked'
                  ? <button className="btn btn-ghost btn-sm" onClick={() => setAct(u)}>Desbloquear</button>
                  : <button className="btn btn-ghost btn-sm" onClick={() => setAct(u)}>Bloquear</button>)}
              </div>
              <div className="a-meta">
                <Badge tone={u.status === 'blocked' ? 'red' : 'green'}>{u.status === 'blocked' ? 'Bloqueado' : 'Ativo'}</Badge>
                {u.isPlatformAdmin && <Badge tone="solid">Admin da plataforma</Badge>}
                <span>{u.stores} loja(s)</span><span>Desde {dateShort(u.createdAt)}</span>
              </div>
            </div>
          ))}
        </div>
      ) : <Empty icon="users" title="Nenhum usuário encontrado" />)}
      {data && <Pager page={page} total={data.total} pageSize={PS} onPage={setPage} />}
      {act && (
        <ActionModal
          title={act.status === 'blocked' ? 'Desbloquear usuário' : 'Bloquear usuário'}
          text={act.status === 'blocked' ? `${act.name} poderá entrar novamente.` : `${act.name} perderá o acesso e todas as sessões serão encerradas.`}
          path={`/admin/users/${act.id}/status`} body={{ status: act.status === 'blocked' ? 'active' : 'blocked' }}
          confirm={act.status === 'blocked' ? 'Desbloquear' : 'Bloquear'} tone={act.status === 'blocked' ? 'primary' : 'red'}
          onClose={() => setAct(null)} onDone={reload} />
      )}
    </div>
  );
}
