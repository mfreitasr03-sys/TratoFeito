import { useEffect, useMemo, useState } from 'react';
import { Badge, Empty, ErrorBox, Field, Kpi, PageLoading, Tabs, useFetch } from '../../components/ui';
import { ConfidenceBadge, Demand, IndicatorMeta, PriceBand, Variation, plural, type DemandData, type IndicatorData, type VariationData } from '../../components/Indicator';
import { brl, dateShort, num, reaisToCents } from '../../lib/format';

type Tab = 'overview' | 'compare' | 'regions';
interface Selected { category: 'car' | 'motorcycle'; brandKey: string; modelKey: string; label: string }
const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'];
// Rotas /radar valem para a loja selecionada: envia X-Store-Id (o cliente só o inclui por padrão em alguns prefixos).
const STORE = { store: true } as const;
const POSITION = { below_band: 'abaixo da faixa observada', within_band: 'dentro da faixa observada', above_band: 'acima da faixa observada' } as const;

export default function Radar() {
  const [tab, setTab] = useState<Tab>('overview');
  const [sel, setSel] = useState<Selected | null>(null);
  const open = (s: Selected, t: Tab) => { setSel(s); setTab(t); };
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Radar de Mercado</h1><Badge tone="green">Sem custo de créditos</Badge></div>
      <div className="alert info" role="note">
        Os indicadores usam <b>preços anunciados</b>, não preços negociados. Anúncio que deixa de aparecer <b>não</b> significa venda. Cada número mostra fonte, período, região e grau de confiabilidade; com amostra pequena, não há estimativa.
      </div>
      <Tabs value={tab} onChange={setTab} items={[{ id: 'overview', label: 'Visão geral' }, { id: 'compare', label: 'Comparativo' }, { id: 'regions', label: 'Regiões' }]} />
      {tab === 'overview' && <Overview onOpen={open} />}
      {tab === 'compare' && <Compare sel={sel} setSel={setSel} />}
      {tab === 'regions' && <Regions sel={sel} setSel={setSel} />}
    </div>
  );
}

function Overview({ onOpen }: { onOpen: (s: Selected, t: Tab) => void }) {
  const [category, setCategory] = useState('');
  const [state, setState] = useState('');
  const d = useFetch<any>('/radar/overview', { category: category || undefined, state: state || undefined }, STORE);
  return (
    <>
      <section className="card"><div className="form-grid two">
        <Field label="Categoria"><select className="input" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">Todas</option><option value="car">Carros</option><option value="motorcycle">Motos</option></select></Field>
        <Field label="Estado (UF)"><select className="input" value={state} onChange={(e) => setState(e.target.value)}><option value="">Todas as regiões</option>{UFS.map((u) => <option key={u}>{u}</option>)}</select></Field>
      </div></section>
      {d.error && <ErrorBox msg={d.error} retry={d.reload} />}
      {d.loading && !d.data ? <PageLoading /> : d.data && (
        <>
          <div className="kpis">
            <Kpi label="Anúncios observados" value={num(d.data.totals.listingsObserved)} icon="search" sub="Sem duplicados prováveis" />
            <Kpi label="Modelos" value={num(d.data.totals.models)} icon="box" />
            <Kpi label="Fontes" value={num(d.data.totals.sources.length)} sub={d.data.totals.sources.map((s: any) => (s.kind === 'internal' ? 'Trato Feito' : s.name)).join(', ') || '—'} icon="store" />
            <Kpi label="Última observação" value={dateShort(d.data.totals.lastObservedAt)} icon="clock" />
          </div>
          {d.data.insufficientData && (
            <div className="alert info" role="status">
              <b>Ainda não há amostra suficiente para estimar faixas de preço.</b> São necessários pelo menos {d.data.settings.minSampleForStats} anúncios observados por modelo. Os volumes abaixo são exibidos sem conclusões de preço.
            </div>
          )}
          {d.data.highlights.length === 0 ? <Empty icon="search" title="Sem anúncios observados" text="Nenhum anúncio de fonte autorizada foi observado para este recorte." /> : (
            <div className="radar-grid">
              {d.data.highlights.map((h: any) => (
                <section key={`${h.category}${h.brandKey}${h.modelKey}`} className="card radar-card">
                  <div className="card-title"><h3 className="truncate">{h.brand} {h.model}</h3><Badge>{plural(h.indicator.sample.observed, 'anúncio', 'anúncios')}</Badge></div>
                  <PriceBand i={h.indicator as IndicatorData} />
                  <IndicatorMeta i={h.indicator as IndicatorData} />
                  <div className="radar-lines">
                    <Variation v={h.variation as VariationData} />
                    <Demand d={h.demand as DemandData} />
                  </div>
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <button className="btn btn-sm" onClick={() => onOpen({ category: h.category, brandKey: h.brandKey, modelKey: h.modelKey, label: `${h.brand} ${h.model}` }, 'compare')}>Comparar</button>
                    <button className="btn btn-ghost btn-sm" onClick={() => onOpen({ category: h.category, brandKey: h.brandKey, modelKey: h.modelKey, label: `${h.brand} ${h.model}` }, 'regions')}>Ver por região</button>
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}

function ModelPicker({ sel, setSel }: { sel: Selected | null; setSel: (s: Selected | null) => void }) {
  const cat = useFetch<{ brands: { brand: string; brandKey: string; category: 'car' | 'motorcycle'; models: { model: string; modelKey: string; listings: number }[] }[] }>('/radar/catalog', undefined, STORE);
  const brands = cat.data?.brands ?? [];
  const brand = useMemo(() => brands.find((b) => sel && b.brandKey === sel.brandKey && b.category === sel.category), [brands, sel]);
  const [brandId, setBrandId] = useState('');
  useEffect(() => { if (sel) setBrandId(`${sel.category}|${sel.brandKey}`); }, [sel]);
  const chosen = brands.find((b) => `${b.category}|${b.brandKey}` === brandId) ?? brand;
  if (cat.loading && !cat.data) return <PageLoading />;
  if (cat.error) return <ErrorBox msg={cat.error} retry={cat.reload} />;
  if (!brands.length) return <Empty icon="search" title="Catálogo vazio" text="Ainda não há modelos observados em fontes autorizadas." />;
  return (
    <div className="form-grid two">
      <Field label="Marca"><select className="input" value={brandId} onChange={(e) => { setBrandId(e.target.value); setSel(null); }}>
        <option value="">Selecione…</option>{brands.map((b) => <option key={`${b.category}|${b.brandKey}`} value={`${b.category}|${b.brandKey}`}>{b.brand} ({b.category === 'car' ? 'carro' : 'moto'})</option>)}
      </select></Field>
      <Field label="Modelo"><select className="input" disabled={!chosen} value={sel?.modelKey ?? ''} onChange={(e) => {
        const m = chosen?.models.find((x) => x.modelKey === e.target.value);
        setSel(m && chosen ? { category: chosen.category, brandKey: chosen.brandKey, modelKey: m.modelKey, label: `${chosen.brand} ${m.model}` } : null);
      }}>
        <option value="">Selecione…</option>{chosen?.models.map((m) => <option key={m.modelKey} value={m.modelKey}>{m.model} ({m.listings})</option>)}
      </select></Field>
    </div>
  );
}

function Compare({ sel, setSel }: { sel: Selected | null; setSel: (s: Selected | null) => void }) {
  const [f, setF] = useState({ modelYear: '', transmission: '', fuel: '', state: '', mileageMin: '', mileageMax: '', price: '' });
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));
  const price = f.price.trim() ? reaisToCents(f.price) : NaN;
  const d = useFetch<any>(sel ? '/radar/compare' : null, sel ? {
    category: sel.category, brandKey: sel.brandKey, modelKey: sel.modelKey, modelYear: f.modelYear || undefined, transmission: f.transmission || undefined,
    fuel: f.fuel || undefined, state: f.state || undefined, mileageMin: f.mileageMin || undefined, mileageMax: f.mileageMax || undefined, price: Number.isFinite(price) && price > 0 ? price : undefined,
  } : undefined, STORE);
  return (
    <>
      <section className="card col" style={{ gap: 12 }}>
        <ModelPicker sel={sel} setSel={setSel} />
        <div className="form-grid two">
          <Field label="Ano-modelo"><input className="input" inputMode="numeric" placeholder="Todos" value={f.modelYear} onChange={(e) => set('modelYear', e.target.value.replace(/\D/g, '').slice(0, 4))} /></Field>
          <Field label="Câmbio"><select className="input" value={f.transmission} onChange={(e) => set('transmission', e.target.value)}><option value="">Todos</option><option value="manual">Manual</option><option value="automatic">Automático</option><option value="cvt">CVT</option><option value="automated">Automatizado</option></select></Field>
          <Field label="Combustível"><select className="input" value={f.fuel} onChange={(e) => set('fuel', e.target.value)}><option value="">Todos</option><option value="flex">Flex</option><option value="gasoline">Gasolina</option><option value="ethanol">Etanol</option><option value="diesel">Diesel</option><option value="hybrid">Híbrido</option><option value="electric">Elétrico</option></select></Field>
          <Field label="Estado (UF)"><select className="input" value={f.state} onChange={(e) => set('state', e.target.value)}><option value="">Todas as regiões</option>{UFS.map((u) => <option key={u}>{u}</option>)}</select></Field>
          <Field label="Km mínima"><input className="input" inputMode="numeric" value={f.mileageMin} onChange={(e) => set('mileageMin', e.target.value.replace(/\D/g, ''))} /></Field>
          <Field label="Km máxima"><input className="input" inputMode="numeric" value={f.mileageMax} onChange={(e) => set('mileageMax', e.target.value.replace(/\D/g, ''))} /></Field>
          <Field label="Preço anunciado para posicionar (R$)" hint="Opcional. Compara com a faixa de preços anunciados."><input className="input" inputMode="decimal" placeholder="Ex.: 85.000" value={f.price} onChange={(e) => set('price', e.target.value)} /></Field>
        </div>
      </section>
      {!sel && <Empty icon="search" title="Escolha marca e modelo" text="O comparativo mostra a faixa de preços anunciados observada para o recorte escolhido." />}
      {sel && d.error && <ErrorBox msg={d.error} retry={d.reload} />}
      {sel && d.loading && !d.data ? <PageLoading /> : sel && d.data && (
        <>
          <section className="card col" style={{ gap: 12 }}>
            <div className="card-title"><h3>{sel.label}</h3></div>
            <PriceBand i={d.data.indicator} mark={d.data.position?.priceCents} />
            <IndicatorMeta i={d.data.indicator} />
            {d.data.position && (
              <div className="alert info" role="status">
                Seu preço de <b>{brl(d.data.position.priceCents)}</b> está <b>{POSITION[d.data.position.position as keyof typeof POSITION]}</b> ({brl(d.data.position.bandCents.p25)} – {brl(d.data.position.bandCents.p75)}).
                <div className="xs" style={{ marginTop: 4 }}>{d.data.position.note}</div>
              </div>
            )}
            {Number.isFinite(price) && price > 0 && !d.data.position && <p className="small muted">Sem faixa de preço para o recorte (amostra insuficiente): não é possível posicionar o preço informado.</p>}
            <div className="radar-lines"><Variation v={d.data.variation} /><Demand d={d.data.demand} /></div>
          </section>
          <section className="card flush">
            <div style={{ padding: 16 }} className="card-title"><h3>Por ano-modelo</h3></div>
            {d.data.byModelYear.length === 0 ? <p className="muted small" style={{ padding: 16 }}>Sem anúncios para este recorte.</p> : (
              <div className="table-wrap"><table className="table">
                <thead><tr><th>Ano-modelo</th><th>Anúncios</th><th>Faixa observada (P25–P75)</th><th>Mediana</th><th>Confiabilidade</th></tr></thead>
                <tbody>{d.data.byModelYear.map((y: any) => (
                  <tr key={y.modelYear}>
                    <td data-label="Ano-modelo"><b>{y.modelYear}</b></td>
                    <td data-label="Anúncios">{num(y.indicator.sample.observed)}</td>
                    <td data-label="Faixa">{y.indicator.price ? `${brl(y.indicator.price.p25Cents)} – ${brl(y.indicator.price.p75Cents)}` : <span className="muted">Amostra insuficiente</span>}</td>
                    <td data-label="Mediana">{y.indicator.price ? brl(y.indicator.price.medianCents) : '—'}</td>
                    <td data-label="Confiabilidade"><ConfidenceBadge c={y.indicator.confidence} /></td>
                  </tr>))}</tbody>
              </table></div>
            )}
          </section>
        </>
      )}
    </>
  );
}

function Regions({ sel, setSel }: { sel: Selected | null; setSel: (s: Selected | null) => void }) {
  const d = useFetch<any>(sel ? '/radar/regions' : null, sel ? { category: sel.category, brandKey: sel.brandKey, modelKey: sel.modelKey } : undefined, STORE);
  return (
    <>
      <section className="card"><ModelPicker sel={sel} setSel={setSel} /></section>
      {!sel && <Empty icon="search" title="Escolha marca e modelo" text="Veja como a faixa de preços anunciados varia por estado." />}
      {sel && d.error && <ErrorBox msg={d.error} retry={d.reload} />}
      {sel && d.loading && !d.data ? <PageLoading /> : sel && d.data && (
        <>
          <section className="card col" style={{ gap: 12 }}>
            <div className="card-title"><h3>{sel.label} — todas as regiões com dados</h3></div>
            <PriceBand i={d.data.national} />
            <IndicatorMeta i={d.data.national} />
          </section>
          <div className="radar-grid">
            {d.data.regions.map((r: any) => (
              <section key={r.state} className="card radar-card">
                <div className="card-title"><h3>{r.state}</h3><Badge>{plural(r.indicator.sample.observed, 'anúncio', 'anúncios')}</Badge></div>
                <PriceBand i={r.indicator} />
                <IndicatorMeta i={r.indicator} />
                <div className="radar-lines"><Variation v={r.variation} /></div>
              </section>
            ))}
          </div>
        </>
      )}
    </>
  );
}
