import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { BarList, ErrorBox, Kpi, LineChart, PageLoading, Spinner } from '../../components/ui';
import { minutes, num } from '../../lib/format';
import { useFetch } from '../../components/ui';
import { useSession } from '../../lib/session';

export default function Dashboard() {
  const { store } = useSession();
  const [days, setDays] = useState(30);
  const range = useMemo(() => {
    const to = new Date(); to.setHours(23, 59, 59, 999);
    const from = new Date(); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - (days - 1));
    return { from: from.toISOString(), to: to.toISOString() };
  }, [days]);
  const { data: d, loading, error, reload } = useFetch<any>(store ? '/crm/dashboard' : null, range);
  if (error) return <ErrorBox msg={error} retry={reload} />;
  if (!d) return <PageLoading />;

  const labels: string[] = d.series.map((s: any) => s.day);
  return (
    <div className="col" style={{ gap: 18 }}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div><h1>Dashboard comercial</h1><p className="muted">{store?.name}</p></div>
        <div className="row">
          {loading && <Spinner />}
          <select className="select" style={{ width: 'auto' }} aria-label="Período" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={7}>Últimos 7 dias</option><option value={30}>Últimos 30 dias</option><option value={90}>Últimos 90 dias</option>
          </select>
          <Link to="/lojista/estoque/novo" className="btn btn-primary"><Icon name="plus" size={18} />Novo veículo</Link>
        </div>
      </div>

      {(d.leads.new > 0 || d.leads.followupsDue > 0 || d.leads.unreadMessages > 0) && (
        <div className="card row wrap" style={{ gap: 14, background: 'var(--navy-50)' }}>
          <Icon name="zap" size={20} /><b>Precisa de atenção:</b>
          {d.leads.new > 0 && <Link to="/lojista/pipeline">{d.leads.new} lead(s) novo(s)</Link>}
          {d.leads.followupsDue > 0 && <Link to="/lojista/leads">{d.leads.followupsDue} retorno(s) vencido(s)</Link>}
          {d.leads.unreadMessages > 0 && <Link to="/lojista/conversas">{d.leads.unreadMessages} mensagem(ns) não lida(s)</Link>}
        </div>
      )}

      <div className="kpis">
        <Kpi icon="box" label="Veículos anunciados" value={num(d.vehicles.announced)} sub={`${d.vehicles.drafts} em rascunho`} />
        <Kpi icon="check" tone="good" label="Disponíveis" value={num(d.vehicles.available)} sub={`${d.vehicles.reserved} reservado(s)`} />
        <Kpi icon="users" tone="accent" label="Leads recebidos" value={num(d.leads.received)} sub="no período" />
        <Kpi icon="flame" tone="alert" label="Leads novos" value={num(d.leads.new)} sub="aguardando 1º contato" />
        <Kpi icon="chat" label="Em negociação" value={num(d.leads.negotiating)} sub={`${d.leads.inProgress} em andamento`} />
        <Kpi icon="tag" tone="good" label="Vendas realizadas" value={num(d.sales.count)} sub={`${num(d.vehicles.soldTotal)} vendidos no total`} />
        <Kpi icon="trend" tone="accent" label="Taxa de conversão" value={`${String(d.sales.conversionRate).replace('.', ',')}%`} sub="vendas / leads do período" />
        <Kpi icon="calendar" label="Retornos vencidos" value={num(d.leads.followupsDue)} sub="follow-ups pendentes" />
      </div>

      <div className="grid-2 wide-left">
        <section className="card"><div className="card-title"><h3>Leads e vendas por dia</h3></div>
          <LineChart labels={labels} series={[{ name: 'Leads', color: '#0a3b82', values: d.series.map((s: any) => s.leads) }, { name: 'Vendas', color: '#14a06a', values: d.series.map((s: any) => s.won) }]} />
        </section>
        <section className="card"><div className="card-title"><h3>Veículos mais visualizados</h3><Link to="/lojista/estoque" className="small">Estoque</Link></div>
          <BarList items={d.topViewed.map((v: any) => ({ label: v.title, value: v.value }))} />
          <div className="divider" style={{ margin: '14px 0' }} />
          <div className="card-title"><h3>Mais favoritados</h3></div>
          <BarList tone="red" items={d.topFavorited.map((v: any) => ({ label: v.title, value: v.value }))} />
        </section>
      </div>

      {store?.role !== 'seller' && (
        <section className="card flush">
          <div className="card-title" style={{ padding: '14px 16px 0' }}><h3>Desempenho dos vendedores</h3><Link to="/lojista/indicadores" className="small">Indicadores</Link></div>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Vendedor</th><th className="num">Leads</th><th className="num">Ativos</th><th className="num">Vendas</th><th className="num">Conversão</th><th className="num">1ª resposta</th></tr></thead>
              <tbody>{d.sellers.map((s: any) => (
                <tr key={s.userId}><td><b>{s.name}</b><div className="xs faint">{s.role === 'owner' ? 'Proprietário' : s.role === 'manager' ? 'Gerente' : 'Vendedor'}</div></td>
                  <td className="num">{s.leads}</td><td className="num">{s.active}</td><td className="num">{s.won}</td><td className="num">{String(s.conversionRate).replace('.', ',')}%</td><td className="num">{minutes(s.avgResponseMinutes)}</td></tr>
              ))}{!d.sellers.length && <tr><td colSpan={6} className="muted">Sem vendedores.</td></tr>}</tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
