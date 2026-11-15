import { useState } from 'react';
import { Badge, Empty, ErrorBox, PageLoading, Pager, useDebounced, useFetch } from '../../components/ui';
import { dateShort } from '../../lib/format';
import { ActionModal, SEARCH } from './_kit';

interface S { id: string; name: string; slug: string; city?: string; state?: string; status: string; company: string; vehicles: number; leads: number; plan?: string | null; createdAt: string }
const PS = 30;

export default function Stores() {
  const [q, setQ] = useState(''); const [status, setStatus] = useState(''); const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const { data, loading, error, reload } = useFetch<{ total: number; items: S[] }>('/admin/stores', { q: dq, status, page, pageSize: PS });
  const [act, setAct] = useState<S | null>(null);
  const susp = act?.status === 'suspended';

  return (
    <div>
      <div className="page-head"><div><h1>Empresas e lojas</h1><p className="muted small">{data ? `${data.total} loja(s)` : ' '}</p></div></div>
      <div className="a-toolbar">
        {SEARCH(q, (v) => { setQ(v); setPage(1); }, 'Buscar por loja, empresa ou cidade')}
        <select className="select" aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Todos os status</option><option value="active">Ativas</option><option value="suspended">Suspensas</option>
        </select>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data ? <PageLoading /> : data && (data.items.length ? (
        <div className="card flush a-list">
          {data.items.map((s) => (
            <div className="a-row" key={s.id}>
              <div className="a-main"><b>{s.name}</b><span className="small muted">{s.company}{s.city ? ` · ${s.city}${s.state ? '/' + s.state : ''}` : ''}</span></div>
              <div className="a-actions"><button className="btn btn-ghost btn-sm" onClick={() => setAct(s)}>{s.status === 'suspended' ? 'Reativar' : 'Suspender'}</button></div>
              <div className="a-meta">
                <Badge tone={s.status === 'suspended' ? 'red' : 'green'}>{s.status === 'suspended' ? 'Suspensa' : 'Ativa'}</Badge>
                <span>{s.vehicles} anúncio(s) no ar</span><span>{s.leads} lead(s)</span><span>Plano: {s.plan ?? 'sem plano'}</span><span>Desde {dateShort(s.createdAt)}</span>
              </div>
            </div>
          ))}
        </div>
      ) : <Empty icon="store" title="Nenhuma loja encontrada" />)}
      {data && <Pager page={page} total={data.total} pageSize={PS} onPage={setPage} />}
      {act && (
        <ActionModal title={susp ? 'Reativar loja' : 'Suspender loja'}
          text={susp ? `${act.name} voltará a operar normalmente.` : `${act.name} ficará suspensa na plataforma. A ação é registrada na auditoria.`}
          path={`/admin/stores/${act.id}/status`} body={{ status: susp ? 'active' : 'suspended' }}
          confirm={susp ? 'Reativar' : 'Suspender'} tone={susp ? 'primary' : 'red'} onClose={() => setAct(null)} onDone={reload} />
      )}
    </div>
  );
}
