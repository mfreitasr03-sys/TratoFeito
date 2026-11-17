import { useState } from 'react';
import { Badge, Empty, ErrorBox, Field, Kpi, PageLoading, useFetch } from '../../components/ui';
import { brl, km, num } from '../../lib/format';
import { STORE } from './radar-common';

const POS: Record<string, { label: string; tone?: 'green' | 'red' | 'gray' }> = {
  below_band: { label: 'Abaixo da faixa', tone: 'gray' }, within_band: { label: 'Dentro da faixa', tone: 'green' }, above_band: { label: 'Acima da faixa', tone: 'red' },
};
const LEVEL: Record<string, string> = { high: 'alta', medium: 'média', low: 'baixa' };

export function Stock() {
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState('');
  const d = useFetch<any>('/radar/stock', { category: category || undefined, status: status || undefined }, STORE);
  return (
    <>
      <section className="card"><div className="form-grid two">
        <Field label="Categoria"><select className="input" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">Todas</option><option value="car">Carros</option><option value="motorcycle">Motos</option></select></Field>
        <Field label="Situação do anúncio"><select className="input" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Publicados e reservados</option><option value="published">Publicados</option><option value="reserved">Reservados</option></select></Field>
      </div></section>
      {d.error && <ErrorBox msg={d.error} retry={d.reload} />}
      {d.loading && !d.data ? <PageLoading /> : d.data && (
        <>
          <div className="kpis">
            <Kpi label="Veículos no radar" value={num(d.data.summary.total)} />
            <Kpi label="Abaixo da faixa" value={num(d.data.summary.belowBand)} />
            <Kpi label="Acima da faixa" value={num(d.data.summary.aboveBand)} />
            <Kpi label="Sem amostra" value={num(d.data.summary.insufficient)} sub={`${num(d.data.summary.reviewSuggested)} p/ revisar`} />
          </div>
          {d.data.truncatedModels && <div className="alert info" role="note">Exibindo apenas parte dos modelos do estoque (limite de comparação).</div>}
          {d.data.items.length === 0 ? <Empty icon="box" title="Nenhum veículo para comparar" text="Publique veículos no estoque para compará-los com o mercado." /> : (
            <div className="radar-grid">
              {d.data.items.map((i: any) => (
                <section key={i.vehicleId} className="card radar-card">
                  <div className="card-title"><h3 className="truncate">{i.brand} {i.model}</h3>{i.market ? <Badge tone={POS[i.market.position].tone}>{POS[i.market.position].label}</Badge> : <Badge>Sem amostra</Badge>}</div>
                  <p className="small muted">{i.version ? `${i.version} · ` : ''}{i.manufactureYear}/{i.modelYear} · {km(i.mileage)} · {i.status === 'reserved' ? 'Reservado' : 'Publicado'}{i.daysPublished != null && ` há ${num(i.daysPublished)} dias`}</p>
                  <div className="radar-lines">
                    <span><b>{brl(i.priceCents)}</b>{i.market?.vsMedianPct != null && <> · {Math.abs(i.market.vsMedianPct).toLocaleString('pt-BR')}% {i.market.vsMedianPct < 0 ? 'abaixo' : 'acima'} da mediana</>}</span>
                    {i.market && <span className="xs muted">Faixa observada (P25–P75): {brl(i.market.band.p25Cents)} – {brl(i.market.band.p75Cents)} · mediana {brl(i.market.band.medianCents)}</span>}
                  </div>
                  <p className="small">{i.hint}</p>
                  <div className="radar-meta xs muted">
                    <span>Interesse ({i.interest.windowDays}d): {num(i.interest.views)} visualizações · {num(i.interest.favorites)} favoritos · {num(i.interest.contacts)} contatos</span>
                    {i.market && <><span>Amostra: {num(i.market.sample)} · confiabilidade {LEVEL[i.market.confidence] ?? i.market.confidence}</span><span>{i.market.comparedWith}</span></>}
                  </div>
                </section>
              ))}
            </div>
          )}
          <section className="col" style={{ gap: 12 }}>
            <div className="card-title"><h3>Modelos com interesse que você não tem</h3></div>
            {d.data.gaps.length === 0 ? <p className="muted small">Nenhum modelo com interesse suficiente (mínimo de usuários distintos para preservar a privacidade).</p> : (
              <section className="card flush"><div className="table-wrap"><table className="table">
                <thead><tr><th>Modelo</th><th>Anúncios observados</th><th>Interesse</th></tr></thead>
                <tbody>{d.data.gaps.map((g: any) => (
                  <tr key={`${g.category}|${g.brand}|${g.model}`}>
                    <td data-label="Modelo"><b>{g.brand} {g.model}</b></td>
                    <td data-label="Anúncios observados">{num(g.listingsObserved)}</td>
                    <td data-label="Interesse">{g.demand.label}</td>
                  </tr>))}</tbody>
              </table></div></section>
            )}
          </section>
          <ul className="muted xs">{d.data.notes.map((n: string) => <li key={n}>{n}</li>)}</ul>
        </>
      )}
    </>
  );
}
