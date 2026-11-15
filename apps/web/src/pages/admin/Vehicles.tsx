import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Empty, ErrorBox, PageLoading, Pager, useDebounced, useFetch } from '../../components/ui';
import { L, brl, dateShort } from '../../lib/format';
import { ActionModal, SEARCH } from './_kit';

interface V { id: string; title: string; priceCents: number; status: string; store: string; createdAt: string }
const PS = 30;
const TONE: Record<string, '' | 'green' | 'amber' | 'gray' | 'red'> = { published: 'green', reserved: 'amber', sold: 'gray', archived: 'gray', draft: '', pending: 'amber' };

export default function Vehicles() {
  const [q, setQ] = useState(''); const [status, setStatus] = useState(''); const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const { data, loading, error, reload } = useFetch<{ total: number; items: V[] }>('/admin/vehicles', { q: dq, status, page, pageSize: PS });
  const [act, setAct] = useState<V | null>(null);

  return (
    <div>
      <div className="page-head"><div><h1>Anúncios</h1><p className="muted small">{data ? `${data.total} anúncio(s)` : ' '}</p></div></div>
      <div className="a-toolbar">
        {SEARCH(q, (v) => { setQ(v); setPage(1); }, 'Buscar por marca ou modelo')}
        <select className="select" aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Todos os status</option>
          {Object.entries(L.vehicleStatus).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data ? <PageLoading /> : data && (data.items.length ? (
        <div className="card flush a-list">
          {data.items.map((v) => (
            <div className="a-row" key={v.id}>
              <div className="a-main"><b>{v.title}</b><span className="small muted">{v.store}</span></div>
              <div className="a-actions">
                <Link className="btn btn-ghost btn-sm" to={`/veiculo/${v.id}`}>Ver</Link>
                {v.status !== 'archived' && <button className="btn btn-ghost btn-sm" onClick={() => setAct(v)}>Remover</button>}
              </div>
              <div className="a-meta"><Badge tone={TONE[v.status] ?? ''}>{L.vehicleStatus[v.status] ?? v.status}</Badge><span>{brl(v.priceCents)}</span><span>Criado em {dateShort(v.createdAt)}</span></div>
            </div>
          ))}
        </div>
      ) : <Empty icon="car" title="Nenhum anúncio encontrado" />)}
      {data && <Pager page={page} total={data.total} pageSize={PS} onPage={setPage} />}
      {act && (
        <ActionModal title="Remover anúncio (moderação)" text={`${act.title} será arquivado e a loja (${act.store}) será avisada com o motivo.`}
          path={`/admin/vehicles/${act.id}/moderate`} reasonLabel="Motivo (visível à loja)" minReason={3} confirm="Remover anúncio" tone="red"
          onClose={() => setAct(null)} onDone={reload} />
      )}
    </div>
  );
}
