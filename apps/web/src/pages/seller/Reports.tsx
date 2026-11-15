import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Badge, Empty, ErrorBox, Field, Kpi, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { download } from '../../lib/api';
import { L, SOURCES, STAGES, brl, dateTime, num } from '../../lib/format';
import { useSession } from '../../lib/session';
import { RangeFields, useRange } from './_range';

export default function Reports() {
  const { store } = useSession();
  const toast = useToast();
  const r = useRange(30);
  const [f, setF] = useState({ sellerId: '', vehicleId: '', source: '', stage: '', outcome: '' });
  const [busy, setBusy] = useState(false);
  const canSeeTeam = store?.role !== 'seller';
  const team = useFetch<{ members: { userId: string; name: string }[] }>(canSeeTeam ? '/stores/current/team' : null);
  const inv = useFetch<{ items: { id: string; brand: string; model: string; modelYear: number }[] }>('/inventory/vehicles', { pageSize: 100 });
  const q = { ...r.query, ...f };
  const rep = useFetch<any>('/crm/reports', q);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });

  const exportCsv = async () => {
    setBusy(true);
    try { await download('/crm/reports/export.csv', q, 'relatorio-leads.csv'); toast('Relatório exportado', 'success'); }
    catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  const s = rep.data?.summary;
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Relatórios de conversão</h1>
        <button className="btn btn-primary" onClick={exportCsv} disabled={busy || !rep.data?.rows.length}><Icon name="dl" size={18} />{busy ? 'Exportando…' : 'Exportar CSV'}</button></div>
      <section className="card" aria-label="Filtros">
        <div className="form-grid three">
          <RangeFields r={r} />
          {canSeeTeam && <Field label="Vendedor"><select className="select" value={f.sellerId} onChange={set('sellerId')}>
            <option value="">Todos</option><option value="none">Sem responsável</option>{team.data?.members.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}</select></Field>}
          <Field label="Veículo"><select className="select" value={f.vehicleId} onChange={set('vehicleId')}>
            <option value="">Todos</option>{inv.data?.items.map((v) => <option key={v.id} value={v.id}>{v.brand} {v.model} {v.modelYear}</option>)}</select></Field>
          <Field label="Origem do lead"><select className="select" value={f.source} onChange={set('source')}>
            <option value="">Todas</option>{SOURCES.map((x) => <option key={x} value={x}>{L.source[x]}</option>)}</select></Field>
          <Field label="Status (etapa)"><select className="select" value={f.stage} onChange={set('stage')}>
            <option value="">Todas</option>{STAGES.map((x) => <option key={x} value={x}>{L.stage[x]}</option>)}</select></Field>
          <Field label="Resultado comercial"><select className="select" value={f.outcome} onChange={set('outcome')}>
            <option value="">Todos</option><option value="won">Vendido</option><option value="lost">Perdido</option><option value="open">Em aberto</option></select></Field>
        </div>
      </section>
      {rep.error && <ErrorBox msg={rep.error} retry={rep.reload} />}
      {rep.loading && !rep.data ? <PageLoading /> : s && (
        <>
          <div className="kpis">
            <Kpi label="Leads no período" value={num(s.total)} />
            <Kpi label="Vendas" value={num(s.won)} tone="good" />
            <Kpi label="Conversão" value={`${s.conversionRate}%`} tone="accent" sub={`${s.lost} perdidos · ${s.open} em aberto`} />
            <Kpi label="Valor anunciado das vendas" value={brl(s.revenueCents)} sub="Soma dos preços anunciados" />
          </div>
          {rep.data.rows.length === 0 ? <Empty icon="file" title="Nenhum lead com esses filtros" text="Ajuste o período ou limpe os filtros." /> : (
            <section className="card flush">
              <div className="table-wrap">
                <table className="table s-mgmt-table">
                  <thead><tr><th>Lead</th><th>Veículo</th><th>Origem</th><th>Etapa</th><th>Responsável</th><th>Entrada</th></tr></thead>
                  <tbody>{rep.data.rows.slice(0, 200).map((x: any) => (
                    <tr key={x.id}>
                      <td><Link to={`/lojista/leads/${x.id}`}><b>{x.name}</b></Link><div className="xs muted">{x.phone ?? x.email ?? ''}</div></td>
                      <td>{x.vehicle ?? '—'}</td><td>{L.source[x.source] ?? x.source}</td>
                      <td><Badge tone={x.stage === 'won' ? 'green' : x.stage === 'lost' ? 'red' : ''}>{L.stage[x.stage]}</Badge>{x.lostReason && <div className="xs muted">{x.lostReason}</div>}</td>
                      <td>{x.seller ?? '—'}</td><td>{dateTime(x.createdAt)}</td>
                    </tr>))}</tbody>
                </table>
              </div>
              {rep.data.rows.length > 200 && <p className="small muted" style={{ padding: 12 }}>Exibindo 200 de {rep.data.rows.length}. O CSV contém todos.</p>}
            </section>
          )}
        </>
      )}
    </div>
  );
}
