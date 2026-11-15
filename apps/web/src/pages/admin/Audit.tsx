import { useState } from 'react';
import { Empty, ErrorBox, PageLoading, Pager, useDebounced, useFetch } from '../../components/ui';
import { dateTime } from '../../lib/format';
import { SEARCH } from './_kit';

interface E { id: string; action: string; actor?: string | null; store?: string | null; entityType?: string | null; entityId?: string | null; data?: Record<string, unknown> | null; ip?: string | null; createdAt: string }
const PS = 30;

export default function Audit() {
  const [action, setAction] = useState(''); const [page, setPage] = useState(1);
  const dq = useDebounced(action.trim());
  const { data, loading, error, reload } = useFetch<{ events: E[] }>('/admin/audit', { action: dq, page, pageSize: PS });
  const ev = data?.events ?? [];
  // A API não devolve o total: há próxima página quando a atual veio cheia.
  const total = ev.length === PS ? page * PS + 1 : (page - 1) * PS + ev.length;

  return (
    <div>
      <div className="page-head"><div><h1>Auditoria</h1><p className="muted small">Registro de operações sensíveis</p></div></div>
      <div className="a-toolbar">{SEARCH(action, (v) => { setAction(v); setPage(1); }, 'Filtrar por ação (ex.: admin., lead., vehicle.)')}</div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data ? <PageLoading /> : data && (ev.length ? (
        <div className="card flush a-list">
          {ev.map((e) => (
            <div className="a-row" key={e.id}>
              <div className="a-main"><b>{e.action}</b><span className="small muted">{e.actor ?? 'Sistema'}{e.store ? ` · ${e.store}` : ''}</span></div>
              <div className="a-actions small muted">{dateTime(e.createdAt)}</div>
              <div className="a-meta">
                {e.entityType && <span>{e.entityType}{e.entityId ? ` · ${e.entityId.slice(0, 8)}` : ''}</span>}
                {e.ip && <span>IP {e.ip}</span>}
              </div>
              {e.data && Object.keys(e.data).length > 0 && <pre className="a-audit-data">{JSON.stringify(e.data, null, 1)}</pre>}
            </div>
          ))}
        </div>
      ) : <Empty icon="history" title="Nenhum evento encontrado" />)}
      <Pager page={page} total={total} pageSize={PS} onPage={setPage} />
    </div>
  );
}
