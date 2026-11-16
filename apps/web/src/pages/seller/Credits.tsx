import { Badge, Empty, ErrorBox, PageLoading, useFetch } from '../../components/ui';
import { dateTime, num } from '../../lib/format';

const STORE = { store: true } as const; // /credits não está entre os prefixos que enviam X-Store-Id por padrão
const KIND: Record<string, string> = { grant: 'Concessão', adjustment: 'Ajuste', consume: 'Uso', refund: 'Estorno', metered: 'Uso registrado' };

export default function Credits() {
  const d = useFetch<any>('/credits', undefined, STORE);
  if (d.error) return <ErrorBox msg={d.error} retry={d.reload} />;
  if (d.loading && !d.data) return <PageLoading />;
  const w = d.data;
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Créditos</h1><Badge tone={w.unlimited ? 'green' : 'gray'}>{w.unlimited ? 'Validação: uso ilimitado' : 'Cobrado por uso'}</Badge></div>
      <div className="alert info" role="note">{w.note}</div>
      <div className="stat-grid">
        <section className="card"><p className="muted small">Saldo</p><p className="stat-num">{num(w.balance)}</p><p className="xs muted">créditos</p></section>
        <section className="card"><p className="muted small">Concessão por período</p>
          <p className="stat-num">{w.monthlyGrant && w.monthlyGrant.credits > 0 ? num(w.monthlyGrant.credits) : '—'}</p>
          <p className="xs muted">{w.monthlyGrant ? (w.monthlyGrant.credits > 0 ? `plano ${w.monthlyGrant.plan}` : 'nenhuma concessão configurada') : 'sem assinatura ativa'}</p></section>
      </div>
      <section className="card flush">
        <div className="card-title" style={{ padding: '16px 16px 0' }}><h3>{w.unlimited ? 'Custo de referência por ação' : 'Custo por ação'}</h3></div>
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Ação</th><th>{w.unlimited ? 'Referência (não cobrada)' : 'Custo'}</th><th>Situação</th></tr></thead>
          <tbody>{w.actions.map((a: any) => (
            <tr key={a.code}><td data-label="Ação">{a.label}</td><td data-label="Custo">{a.cost === 0 ? 'Sem custo' : `${num(a.cost)} créditos`}</td>
              <td data-label="Situação"><Badge tone={a.enabled ? 'green' : 'gray'}>{a.enabled ? 'Disponível' : 'Indisponível'}</Badge></td></tr>))}</tbody>
        </table></div>
      </section>
      <section className="card flush">
        <div className="card-title" style={{ padding: '16px 16px 0' }}><h3>Uso neste mês</h3></div>
        {w.usageThisMonth.length === 0 ? <p className="muted small" style={{ padding: 16 }}>Nenhum uso registrado neste mês.</p> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Ação</th><th>Usos</th><th>Cobrado</th><th>Custo de referência</th></tr></thead>
            <tbody>{w.usageThisMonth.map((u: any) => <tr key={u.action}><td data-label="Ação">{u.label}</td><td data-label="Usos">{num(u.uses)}</td><td data-label="Cobrado">{num(u.charged)}</td><td data-label="Referência">{num(u.wouldCost)}</td></tr>)}</tbody>
          </table></div>)}
      </section>
      <section className="col" style={{ gap: 8 }}>
        <h3>Extrato</h3>
        {w.ledger.length === 0 ? <Empty icon="card" title="Sem movimentações" text="Concessões, ajustes e usos aparecerão aqui." /> : w.ledger.map((l: any) => (
          <div key={l.id} className="card row" style={{ justifyContent: 'space-between', gap: 12 }}>
            <div className="col" style={{ gap: 2, minWidth: 0 }}>
              <b className="truncate">{KIND[l.kind] ?? l.kind}{l.action ? ` · ${w.actions.find((a: any) => a.code === l.action)?.label ?? l.action}` : ''}</b>
              <span className="xs muted">{dateTime(l.createdAt)}{l.reason ? ` · ${l.reason}` : ''}</span>
            </div>
            <div style={{ textAlign: 'right' }}><b>{l.amount > 0 ? '+' : ''}{num(l.amount)}</b><div className="xs muted">saldo {num(l.balanceAfter)}</div></div>
          </div>))}
      </section>
    </div>
  );
}
