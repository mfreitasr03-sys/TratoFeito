import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Badge, Empty, ErrorBox, Field, Modal, PageLoading, Tabs, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L, dateTime } from '../../lib/format';

interface R { id: string; reason: string; details?: string | null; status: string; reporter: string; store?: string | null; vehicleId?: string | null; vehicle?: string | null; resolutionNote?: string | null; createdAt: string; resolvedAt?: string | null }

function Resolve({ r, onClose, onDone }: { r: R; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<'resolved' | 'dismissed'>('resolved');
  const [note, setNote] = useState(''); const [archive, setArchive] = useState(false);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const submit = async () => {
    setBusy(true);
    try {
      await api(`/admin/reports/${r.id}/resolve`, { body: { status, note: note.trim() || undefined, archiveVehicle: status === 'resolved' && archive } });
      toast('Denúncia tratada', 'success'); onDone(); onClose();
    } catch (e) { setErr(errMsg(e)); setBusy(false); }
  };
  return (
    <Modal title="Tratar denúncia" onClose={onClose}>
      <p className="small"><b>{L.reason[r.reason] ?? r.reason}</b>{r.vehicle ? ` · ${r.vehicle}` : ''}</p>
      {r.details && <p className="small muted">“{r.details}”</p>}
      <Field label="Decisão"><select className="select" value={status} onChange={(e) => setStatus(e.target.value as 'resolved' | 'dismissed')}>
        <option value="resolved">Procedente (resolvida)</option><option value="dismissed">Improcedente (descartar)</option></select></Field>
      {status === 'resolved' && r.vehicleId && (
        <label className="row" style={{ marginBottom: 12 }}><input type="checkbox" checked={archive} onChange={(e) => setArchive(e.target.checked)} /> Remover o anúncio do marketplace</label>
      )}
      <Field label="Observação" error={err}><textarea className="textarea" rows={3} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
        <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
        <button className="btn btn-primary" disabled={busy} onClick={submit}>Confirmar</button>
      </div>
    </Modal>
  );
}

export default function Reports() {
  const [tab, setTab] = useState<'open' | 'resolved' | 'dismissed'>('open');
  const { data, loading, error, reload } = useFetch<{ reports: R[] }>('/admin/reports', { status: tab });
  const [act, setAct] = useState<R | null>(null);
  return (
    <div>
      <div className="page-head"><div><h1>Denúncias</h1><p className="muted small">Moderação de anúncios denunciados por compradores</p></div></div>
      <Tabs value={tab} onChange={setTab} items={[{ id: 'open', label: 'Em aberto' }, { id: 'resolved', label: 'Resolvidas' }, { id: 'dismissed', label: 'Descartadas' }]} />
      <div style={{ marginTop: 12 }}>
        {error && <ErrorBox msg={error} retry={reload} />}
        {loading && !data ? <PageLoading /> : data && (data.reports.length ? (
          <div className="card flush a-list">
            {data.reports.map((r) => (
              <div className="a-row" key={r.id}>
                <div className="a-main"><b>{L.reason[r.reason] ?? r.reason}</b><span className="small muted">{r.vehicle ?? 'Anúncio removido'}{r.store ? ` · ${r.store}` : ''}</span></div>
                <div className="a-actions">
                  {r.vehicleId && <Link className="btn btn-ghost btn-sm" to={`/veiculo/${r.vehicleId}`}>Ver anúncio</Link>}
                  {r.status === 'open' && <button className="btn btn-primary btn-sm" onClick={() => setAct(r)}>Tratar</button>}
                </div>
                <div className="a-meta">
                  <Badge tone={r.status === 'open' ? 'amber' : r.status === 'resolved' ? 'green' : 'gray'}>{r.status === 'open' ? 'Em aberto' : r.status === 'resolved' ? 'Resolvida' : 'Descartada'}</Badge>
                  <span>Por {r.reporter}</span><span>{dateTime(r.createdAt)}</span>
                  {r.details && <span>“{r.details}”</span>}
                  {r.resolutionNote && <span>Resolução: {r.resolutionNote}</span>}
                </div>
              </div>
            ))}
          </div>
        ) : <Empty icon="shield" title="Nenhuma denúncia nesta lista" />)}
      </div>
      {act && <Resolve r={act} onClose={() => setAct(null)} onDone={reload} />}
    </div>
  );
}
