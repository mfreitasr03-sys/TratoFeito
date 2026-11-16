import { useRef, useState } from 'react';
import { Icon } from '../../components/Icon';
import { ApiError, api } from '../../lib/api';
import { Badge, Empty, ErrorBox, Field, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { Demand, IndicatorMeta, PriceBand, Variation } from '../../components/Indicator';
import { brl, dateTime, km, num } from '../../lib/format';
import { ModelPicker, STORE, UFS, type Selected } from './radar-common';

const newKey = () => `web-${crypto.randomUUID()}`;
const costOf = (w: any, code: string) => w?.actions?.find((a: any) => a.code === code);

function CostLine({ w, code, verb }: { w: any; code: string; verb: string }) {
  const a = costOf(w, code); if (!w || !a) return null;
  if (!a.enabled) return <p className="xs muted">Este recurso está indisponível no momento.</p>;
  if (w.unlimited) return <p className="xs muted">Período de validação: sem cobrança{a.cost > 0 ? ` (custo de referência: ${num(a.cost)} créditos)` : ''}. O uso é apenas registrado.</p>;
  return <p className="xs muted">{a.cost > 0 ? `${verb} custa ${num(a.cost)} créditos (saldo: ${num(w.balance)}).` : `${verb} não consome créditos.`}</p>;
}

export function Analyses() {
  const toast = useToast();
  const wallet = useFetch<any>('/credits', undefined, STORE);
  const list = useFetch<any>('/radar/analyses', undefined, STORE);
  const [sel, setSel] = useState<Selected | null>(null);
  const [state, setState] = useState(''); const [year, setYear] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const key = useRef(newKey()); // uma chave por tentativa: duplo clique ou nova tentativa não cobra duas vezes

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sel) { setErr('Escolha marca e modelo'); return; }
    const y = year.trim() ? Number(year) : undefined;
    if (y !== undefined && (!Number.isInteger(y) || y < 1950 || y > 2100)) { setErr('Ano-modelo inválido'); return; }
    setBusy(true); setErr('');
    try {
      const r = await api('/radar/analyses', { body: { category: sel.category, brandKey: sel.brandKey, modelKey: sel.modelKey, state: state || undefined, modelYear: y, idempotencyKey: key.current }, store: true });
      key.current = newKey(); toast('Análise gerada', 'success'); list.reload(); wallet.reload(); setOpenId(r.id);
    } catch (er) { setErr(errMsg(er)); } finally { setBusy(false); }
  };

  if (openId) return <AnalysisView id={openId} wallet={wallet.data} onBack={() => setOpenId(null)} onCharged={wallet.reload} />;
  return (
    <>
      <div className="alert info" role="note">A análise aprofundada é um retrato salvo do mercado de um modelo no momento do pedido: faixa de preço, ano-modelo, região, quilometragem, evolução, interesse e limitações. Reabrir uma análise salva não consome créditos.</div>
      <form className="card col" style={{ gap: 12 }} onSubmit={submit}>
        <h3>Nova análise</h3>
        <ModelPicker sel={sel} setSel={setSel} />
        <div className="form-grid two">
          <Field label="Estado (UF)"><select className="input" value={state} onChange={(e) => setState(e.target.value)}><option value="">Todas as regiões</option>{UFS.map((u) => <option key={u}>{u}</option>)}</select></Field>
          <Field label="Ano-modelo (opcional)"><input className="input" inputMode="numeric" placeholder="ex.: 2021" value={year} onChange={(e) => setYear(e.target.value)} /></Field>
        </div>
        <CostLine w={wallet.data} code="radar.deep_analysis" verb="Gerar a análise" />
        {err && <div className="alert" role="alert">{err}</div>}
        <div><button className="btn btn-primary" disabled={busy || costOf(wallet.data, 'radar.deep_analysis')?.enabled === false}>{busy ? 'Gerando…' : 'Gerar análise'}</button></div>
      </form>
      <section className="col" style={{ gap: 8 }}>
        <h3>Análises salvas</h3>
        {list.error && <ErrorBox msg={list.error} retry={list.reload} />}
        {list.loading && !list.data ? <PageLoading /> : list.data && (list.data.items.length === 0
          ? <Empty icon="search" title="Nenhuma análise ainda" text="Gere a primeira análise acima." />
          : list.data.items.map((a: any) => (
            <button key={a.id} className="card row" style={{ justifyContent: 'space-between', gap: 12, textAlign: 'left', width: '100%' }} onClick={() => setOpenId(a.id)}>
              <span className="col" style={{ gap: 2, minWidth: 0 }}><b className="truncate">{a.title}</b><span className="xs muted">{a.region === 'BR' ? 'Todas as regiões' : a.region}{a.params?.modelYear ? ` · ${a.params.modelYear}` : ''} · {dateTime(a.createdAt)}</span></span>
              <Icon name="chevron" size={18} />
            </button>)))}
      </section>
    </>
  );
}

function AnalysisView({ id, wallet, onBack, onCharged }: { id: string; wallet: any; onBack: () => void; onCharged: () => void }) {
  const toast = useToast();
  const d = useFetch<any>(`/radar/analyses/${id}`, undefined, STORE);
  const [busy, setBusy] = useState(false);
  const exportCsv = async () => {
    setBusy(true);
    try {
      const res = await api<Response>(`/radar/analyses/${id}/export`, { raw: true, store: true, query: { format: 'csv' } });
      const cd = res.headers.get('content-disposition') ?? ''; const name = /filename="([^"]+)"/.exec(cd)?.[1] ?? 'analise.csv';
      const blob = await res.blob(); const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      toast('Exportação concluída', 'success'); onCharged();
    } catch (e) {
      toast(e instanceof ApiError && e.status === 402 ? 'Créditos insuficientes para exportar' : e instanceof ApiError && e.status === 403 ? 'Exportação indisponível no momento' : errMsg(e), 'error');
    } finally { setBusy(false); }
  };
  if (d.error) return <ErrorBox msg={d.error} retry={d.reload} />;
  if (d.loading && !d.data) return <PageLoading />;
  const a = d.data; const r = a.result; const max = Math.max(1, ...(r.distribution?.bins ?? []).map((b: any) => b.count));
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
        <button className="btn btn-ghost btn-sm" onClick={onBack}><Icon name="left" size={16} /> Voltar</button>
        <button className="btn btn-primary btn-sm" disabled={busy || costOf(wallet, 'radar.export')?.enabled === false} onClick={exportCsv}><Icon name="file" size={16} /> {busy ? 'Exportando…' : 'Exportar CSV'}</button>
      </div>
      <CostLine w={wallet} code="radar.export" verb="A primeira exportação desta análise" />
      <section className="card col" style={{ gap: 12 }}>
        <div className="card-title"><h3>{r.scope.brand} {r.scope.model}{r.scope.modelYear ? ` ${r.scope.modelYear}` : ''}</h3><Badge>{r.headline.regionLabel}</Badge></div>
        <p className="xs muted">Retrato gerado em {dateTime(r.generatedAt)}. Não muda ao reabrir.</p>
        <PriceBand i={r.headline} /><IndicatorMeta i={r.headline} />
        <div className="col" style={{ gap: 6 }}><Variation v={r.variation} /><Demand d={r.demand} /></div>
      </section>
      {r.findings.length > 0 && <section className="card col" style={{ gap: 8 }}><h3>Principais pontos</h3><ul className="col" style={{ gap: 6, paddingLeft: 18 }}>{r.findings.map((f: string, i: number) => <li key={i} className="small">{f}</li>)}</ul></section>}
      {r.distribution && (
        <section className="card col" style={{ gap: 8 }}><h3>Distribuição de preços anunciados</h3>
          {r.distribution.bins.map((b: any, i: number) => (
            <div key={i} className="row" style={{ gap: 8, alignItems: 'center' }}>
              <span className="xs muted" style={{ width: 150, flex: 'none' }}>{brl(b.fromCents)} – {brl(b.toCents)}</span>
              <span style={{ flex: 1, minWidth: 0, background: 'var(--surface-2, #eef2f7)', borderRadius: 4 }}><span style={{ display: 'block', height: 12, borderRadius: 4, background: 'var(--navy, #0b2a5b)', width: `${(b.count / max) * 100}%` }} /></span>
              <span className="xs" style={{ width: 28, textAlign: 'right', flex: 'none' }}>{b.count}</span>
            </div>))}
          <p className="xs muted">{r.distribution.basis}.</p>
        </section>)}
      <BreakTable title="Por ano-modelo" first="Ano-modelo" rows={r.byModelYear.map((y: any) => ({ k: String(y.modelYear), ind: y }))} />
      {r.byRegion.length > 0 && <BreakTable title="Por região" first="UF" rows={r.byRegion.map((g: any) => ({ k: g.state, ind: g }))} />}
      <section className="card flush"><div className="card-title" style={{ padding: '16px 16px 0' }}><h3>Por quilometragem</h3></div>
        <div className="table-wrap"><table className="table"><thead><tr><th>Faixa</th><th>Anúncios</th><th>Mediana</th></tr></thead>
          <tbody>{r.byMileage.map((m: any) => <tr key={m.fromKm}><td data-label="Faixa">{km(m.fromKm)} {m.toKm == null ? 'ou mais' : `a ${km(m.toKm)}`}</td><td data-label="Anúncios">{num(m.n)}</td><td data-label="Mediana">{m.sufficient ? brl(m.medianCents) : <span className="muted">amostra insuficiente</span>}</td></tr>)}</tbody></table></div></section>
      {r.permanence && <section className="card col" style={{ gap: 6 }}><h3>Permanência observada</h3>
        <p className="small">{num(r.permanence.newListings7d)} de {num(r.permanence.observedListings)} anúncios surgiram nos últimos 7 dias; mediana de {String(r.permanence.medianDaysObserved).replace('.', ',')} dias de observação.</p><p className="xs muted">{r.permanence.note}</p></section>}
      <section className="card col" style={{ gap: 6 }}><h3>Evolução da mediana</h3>
        {r.trend.available ? <div className="col" style={{ gap: 4 }}>{r.trend.points.map((p: any) => <div key={p.date} className="row small" style={{ justifyContent: 'space-between' }}><span>{p.date.split('-').reverse().join('/')}</span><b>{brl(p.medianCents)}</b><span className="muted">{num(p.n)} anúncios</span></div>)}</div>
          : <p className="small muted">{r.trend.reason}</p>}</section>
      {r.opportunities && <section className="card"><p className="small"><b>{num(r.opportunities.belowBandCount)}</b> anúncios de fontes externas abaixo da faixa observada ({num(r.opportunities.newLast24h)} nas últimas 24 h). Veja a aba Oportunidades.</p></section>}
      <section className="alert info" role="note"><b>Limitações</b><ul style={{ paddingLeft: 18, marginTop: 6 }}>{r.limitations.map((l: string, i: number) => <li key={i} className="small">{l}</li>)}</ul></section>
    </div>
  );
}

const LEVEL_PT: Record<string, string> = { high: 'alta', medium: 'média', low: 'baixa', insufficient: 'insuficiente' };
function BreakTable({ title, first, rows }: { title: string; first: string; rows: { k: string; ind: any }[] }) {
  return (
    <section className="card flush"><div className="card-title" style={{ padding: '16px 16px 0' }}><h3>{title}</h3></div>
      <div className="table-wrap"><table className="table"><thead><tr><th>{first}</th><th>Anúncios</th><th>Mediana e faixa</th></tr></thead>
        <tbody>{rows.map(({ k, ind }) => (
          <tr key={k}><td data-label={first}>{k}</td><td data-label="Anúncios">{num(ind.sample.observed)}</td>
            <td data-label="Mediana">{ind.price
              ? <><b>{brl(ind.price.medianCents)}</b><div className="xs muted">{brl(ind.price.p25Cents)} – {brl(ind.price.p75Cents)} · confiabilidade {LEVEL_PT[ind.confidence.level]}</div></>
              : <span className="muted">amostra insuficiente</span>}</td></tr>))}</tbody></table></div></section>
  );
}
