import { Link } from 'react-router-dom';
import { ErrorBox, Kpi, PageLoading, useFetch } from '../../components/ui';
import { brl, num } from '../../lib/format';

interface O { users: number; companies: number; stores: number; liveVehicles: number; leads: number; sales: number; conversations: number; openReports: number; activeSubscriptions: number; pastDueSubscriptions: number; mrrCents: number; newUsers7d: number }

export default function Overview() {
  const { data: o, loading, error, reload } = useFetch<O>('/admin/overview');
  if (loading && !o) return <PageLoading />;
  if (error || !o) return <ErrorBox msg={error ?? 'Sem dados'} retry={reload} />;
  const conv = o.leads ? `${((o.sales / o.leads) * 100).toFixed(1).replace('.', ',')}%` : '—';
  return (
    <div>
      <div className="page-head"><div><h1>Visão geral da plataforma</h1><p className="muted small">Indicadores consolidados de todas as lojas</p></div></div>
      <div className="kpis">
        <Kpi icon="users" label="Usuários" value={num(o.users)} sub={`+${num(o.newUsers7d)} nos últimos 7 dias`} />
        <Kpi icon="store" label="Empresas / lojas" value={`${num(o.companies)} / ${num(o.stores)}`} />
        <Kpi icon="car" label="Anúncios no ar" value={num(o.liveVehicles)} />
        <Kpi icon="chat" label="Conversas" value={num(o.conversations)} />
        <Kpi icon="zap" label="Leads" value={num(o.leads)} />
        <Kpi icon="check" tone="good" label="Vendas concluídas" value={num(o.sales)} sub={`Conversão ${conv}`} />
        <Kpi icon="card" tone="accent" label="MRR" value={brl(o.mrrCents)} sub={`${num(o.activeSubscriptions)} assinaturas ativas`} />
        <Kpi icon="alert" tone={o.openReports || o.pastDueSubscriptions ? 'alert' : ''} label="Pendências" value={num(o.openReports + o.pastDueSubscriptions)} sub={`${o.openReports} denúncias · ${o.pastDueSubscriptions} pgto. pendentes`} />
      </div>
      <div className="grid-2" style={{ marginTop: 16 }}>
        <div className="card"><div className="card-title"><h3>Moderação</h3></div>
          <p className="muted small">{o.openReports ? `${o.openReports} denúncia(s) aguardando análise.` : 'Nenhuma denúncia em aberto.'}</p>
          <Link className="btn btn-ghost btn-sm" to="/admin/denuncias">Ver denúncias</Link></div>
        <div className="card"><div className="card-title"><h3>Receita</h3></div>
          <p className="muted small">{o.pastDueSubscriptions ? `${o.pastDueSubscriptions} assinatura(s) com pagamento pendente.` : 'Sem pagamentos pendentes.'}</p>
          <Link className="btn btn-ghost btn-sm" to="/admin/assinaturas">Ver assinaturas</Link></div>
      </div>
    </div>
  );
}
