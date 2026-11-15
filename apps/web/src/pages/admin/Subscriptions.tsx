import { useState } from 'react';
import { Badge, Empty, ErrorBox, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L, brl, dateShort } from '../../lib/format';

interface Sub { id: string; status: string; store: string; plan: string; priceCents: number; currentPeriodEnd?: string | null; cancelAtPeriodEnd: boolean; pendingPaymentId?: string | null }
const TONE: Record<string, 'green' | 'amber' | 'red' | 'gray'> = { active: 'green', trialing: 'amber', past_due: 'red', canceled: 'gray' };

export default function Subscriptions() {
  const [status, setStatus] = useState('');
  const { data, loading, error, reload } = useFetch<{ subscriptions: Sub[] }>('/admin/subscriptions', { status });
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);

  const markPaid = async (s: Sub) => {
    if (!s.pendingPaymentId) return;
    setBusy(s.id);
    try { await api(`/admin/payments/${s.pendingPaymentId}/mark-paid`, { method: 'POST' }); toast('Pagamento confirmado', 'success'); reload(); }
    catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(null); }
  };

  return (
    <div>
      <div className="page-head"><div><h1>Assinaturas</h1><p className="muted small">{data ? `${data.subscriptions.length} assinatura(s)` : ' '}</p></div></div>
      <div className="a-toolbar">
        <select className="select" aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Todos os status</option>{Object.entries(L.subStatus).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {loading && !data ? <PageLoading /> : data && (data.subscriptions.length ? (
        <div className="card flush a-list">
          {data.subscriptions.map((s) => (
            <div className="a-row" key={s.id}>
              <div className="a-main"><b>{s.store}</b><span className="small muted">{s.plan} · {brl(s.priceCents)}</span></div>
              <div className="a-actions">
                {s.pendingPaymentId && <button className="btn btn-green btn-sm" disabled={busy === s.id} onClick={() => markPaid(s)}>Confirmar pagamento</button>}
              </div>
              <div className="a-meta">
                <Badge tone={TONE[s.status] ?? 'gray'}>{L.subStatus[s.status] ?? s.status}</Badge>
                {s.currentPeriodEnd && <span>Período até {dateShort(s.currentPeriodEnd)}</span>}
                {s.cancelAtPeriodEnd && <Badge tone="amber">Cancela no fim do período</Badge>}
              </div>
            </div>
          ))}
        </div>
      ) : <Empty icon="card" title="Nenhuma assinatura" />)}
    </div>
  );
}
