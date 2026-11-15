import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Avatar, Badge, BarList, Empty, ErrorBox, Kpi, PageLoading, Tabs, useFetch } from '../../components/ui';
import { L, minutes, num } from '../../lib/format';
import { useSession } from '../../lib/session';
import { RangeFields, useRange } from './_range';

type Tab = 'perf' | 'followers' | 'matches';

export default function Indicators() {
  const { store } = useSession();
  const canManage = store?.role !== 'seller';
  const [tab, setTab] = useState<Tab>('perf');
  const items = [{ id: 'perf' as Tab, label: 'Desempenho' }, ...(canManage ? [{ id: 'followers' as Tab, label: 'Seguidores' }, { id: 'matches' as Tab, label: 'Matches' }] : [])];
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Indicadores</h1></div>
      <Tabs value={tab} onChange={setTab} items={items} />
      {tab === 'perf' && <Perf />}
      {tab === 'followers' && <Followers />}
      {tab === 'matches' && <Matches />}
    </div>
  );
}

function Perf() {
  const r = useRange(30);
  const d = useFetch<any>('/crm/indicators', r.query);
  return (
    <>
      <section className="card"><div className="form-grid two"><RangeFields r={r} /></div></section>
      {d.error && <ErrorBox msg={d.error} retry={d.reload} />}
      {d.loading && !d.data ? <PageLoading /> : d.data && (
        <>
          <div className="kpis">
            <Kpi label="Leads recebidos" value={num(d.data.received)} icon="users" />
            <Kpi label="Leads atendidos" value={num(d.data.attended)} sub={`${d.data.attendedRate}% dos recebidos`} tone="accent" icon="chat" />
            <Kpi label="Tempo médio de atendimento" value={minutes(d.data.avgResponseMinutes)} sub="Até a primeira resposta" icon="clock" />
            <Kpi label="Taxa de conversão" value={`${d.data.conversionRate}%`} sub={`${d.data.sales} vendas`} tone="good" icon="trend" />
          </div>
          <div className="grid-2">
            <section className="card"><div className="card-title"><h3>Origem dos leads</h3></div>
              <BarList items={d.data.bySource.map((s: any) => ({ label: L.source[s.source] ?? s.source, value: s.leads }))} /></section>
            <section className="card"><div className="card-title"><h3>Funil por etapa</h3></div>
              <BarList items={d.data.byStage.map((s: any) => ({ label: L.stage[s.stage], value: s.count }))} /></section>
            <section className="card"><div className="card-title"><h3>Motivos de perda</h3></div>
              <BarList tone="red" items={d.data.lostReasons.map((s: any) => ({ label: s.reason, value: s.count }))} /></section>
            <section className="card"><div className="card-title"><h3>Vendas por veículo</h3></div>
              <BarList tone="green" items={d.data.byVehicle.filter((v: any) => v.sales > 0).map((v: any) => ({ label: v.title, value: v.sales }))} /></section>
            {d.data.bySeller.length > 0 && <section className="card"><div className="card-title"><h3>Vendas por vendedor</h3></div>
              <BarList tone="green" items={d.data.bySeller.map((s: any) => ({ label: s.name, value: s.won }))} /></section>}
            <section className="card"><div className="card-title"><h3>Veículos mais procurados</h3></div>
              {d.data.mostWanted.length === 0 ? <p className="muted small">Sem veículos publicados.</p> : d.data.mostWanted.map((v: any) => (
                <div key={v.id} className="list-item" style={{ padding: '8px 0' }}>
                  <Link to={`/lojista/estoque/${v.id}`} className="grow truncate" style={{ fontWeight: 600 }}>{v.title}</Link>
                  <span className="xs muted">{v.views} vis. · {v.favorites} fav. · {v.leads} leads</span>
                </div>))}</section>
          </div>
          {d.data.bySeller.length > 0 && (
            <section className="card flush"><div style={{ padding: 16 }} className="card-title"><h3>Desempenho individual</h3></div>
              <div className="table-wrap"><table className="table"><thead><tr><th>Vendedor</th><th className="num">Leads</th><th className="num">Em andamento</th><th className="num">Vendas</th><th className="num">Conversão</th><th className="num">Resposta</th></tr></thead>
                <tbody>{d.data.bySeller.map((s: any) => <tr key={s.userId}><td><b>{s.name}</b> <Badge tone="gray">{L.role[s.role]}</Badge></td><td className="num">{s.leads}</td><td className="num">{s.active}</td><td className="num">{s.won}</td><td className="num">{s.conversionRate}%</td><td className="num">{minutes(s.avgResponseMinutes)}</td></tr>)}</tbody></table></div></section>
          )}
        </>
      )}
    </>
  );
}

function Followers() {
  const d = useFetch<{ total: number; followers: { since: string; shared: boolean; name: string; email?: string; phone?: string; city?: string; state?: string }[] }>('/stores/current/followers');
  if (d.loading) return <PageLoading />;
  if (d.error) return <ErrorBox msg={d.error} retry={d.reload} />;
  const shared = d.data!.followers.filter((f) => f.shared).length;
  return (
    <>
      <div className="kpis"><Kpi label="Compradores que acompanham" value={num(d.data!.total)} icon="heart" /><Kpi label="Perfil compartilhado" value={num(shared)} sub="Autorizaram o contato" tone="good" /><Kpi label="Anônimos" value={num(d.data!.total - shared)} sub="Privacidade preservada (LGPD)" /></div>
      <section className="card flush">
        {d.data!.followers.length === 0 ? <Empty icon="heart" title="Ainda sem seguidores" text="Quando compradores acompanharem a loja, eles aparecem aqui." /> : d.data!.followers.map((f, i) => (
          <div key={i} className="list-item" style={{ padding: '12px 16px' }}>
            <Avatar name={f.name} />
            <div className="grow"><b className="truncate">{f.name}</b>
              <div className="small muted truncate">{f.shared ? [f.city && `${f.city}${f.state ? '/' + f.state : ''}`, f.email, f.phone].filter(Boolean).join(' · ') : 'Não autorizou o compartilhamento do perfil'}</div></div>
            <span className="xs muted">desde {new Date(f.since).toLocaleDateString('pt-BR')}</span>
          </div>))}
      </section>
    </>
  );
}

function Matches() {
  const d = useFetch<any>('/crm/matches');
  if (d.loading) return <PageLoading />;
  if (d.error) return <ErrorBox msg={d.error} retry={d.reload} />;
  const m = d.data;
  return (
    <>
      <div className="kpis"><Kpi label="Seguidores" value={num(m.followersTotal)} /><Kpi label="Perfis visíveis" value={num(m.visibleFollowers)} sub="Compartilharam o perfil" /><Kpi label="Compradores compatíveis" value={num(m.compatibleBuyers.length)} tone="good" sub="Preferências batem com o estoque" /></div>
      <div className="grid-2">
        <section className="card"><div className="card-title"><h3>Interesse por veículo</h3></div>
          {m.interestByVehicle.length === 0 ? <p className="muted small">Sem dados ainda.</p> : m.interestByVehicle.map((v: any) => (
            <div key={v.id} className="list-item" style={{ padding: '8px 0' }}><span className="grow truncate">{v.title}</span><Badge tone="red">{v.favorites} fav.</Badge><Badge>{v.swipeLikes} curtidas</Badge></div>))}</section>
        <section className="card"><div className="card-title"><h3>Compradores compatíveis</h3></div>
          {m.compatibleBuyers.length === 0 ? <p className="muted small">Nenhum seguidor com perfil compartilhado combina com o estoque atual.</p> : m.compatibleBuyers.map((b: any) => (
            <div key={b.buyerId} className="list-item" style={{ padding: '10px 0', alignItems: 'flex-start' }}>
              <Avatar name={b.name} /><div className="grow"><b>{b.name}</b><div className="xs muted">{b.city}{b.state ? `/${b.state}` : ''} · {b.matchCount} veículo(s) compatível(is)</div>
                <div className="xs">{b.matchingVehicles.map((v: any) => v.title).join(' · ')}</div></div></div>))}</section>
      </div>
    </>
  );
}
