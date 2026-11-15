import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Empty, ErrorBox, Field, Modal, Pager, Tabs, useDebounced, useFetch } from '../../components/ui';
import { VehicleCard, VehicleGrid, VehicleSkeletons } from '../../components/vehicle';
import { L, num } from '../../lib/format';
import type { Store, Vehicle } from '../../lib/types';

interface Facets { brands: { brand: string; category: string; count: number; models: string[] }[]; cities: { city: string; state: string; count: number }[]; features: string[] }
type F = Record<string, string>;
const KEYS = ['q', 'category', 'brand', 'model', 'yearMin', 'yearMax', 'priceMin', 'priceMax', 'mileageMax', 'fuel', 'transmission', 'city', 'state', 'storeId', 'features', 'sort'] as const;
const SORTS = { recent: 'Mais recentes', price_asc: 'Menor preço', price_desc: 'Maior preço', year_desc: 'Mais novos', mileage_asc: 'Menor km' };
const PAGE_SIZE = 12;
const toReais = (c?: string) => (c ? String(Math.round(Number(c) / 100)) : '');
const toCents = (r: string) => (r ? String(Math.round(Number(r.replace(/\D/g, '')) * 100)) : '');

function Filters({ f, set, facets, stores }: { f: F; set: (p: F) => void; facets: Facets | null; stores: Store[] }) {
  const brands = (facets?.brands ?? []).filter((b) => !f.category || b.category === f.category);
  const brandNames = [...new Set(brands.map((b) => b.brand))];
  const models = [...new Set((facets?.brands ?? []).filter((b) => b.brand.toLowerCase() === (f.brand ?? '').toLowerCase() && (!f.category || b.category === f.category)).flatMap((b) => b.models))];
  const feats = (f.features ?? '').split(',').filter(Boolean);
  const toggleFeat = (x: string) => set({ features: (feats.includes(x) ? feats.filter((y) => y !== x) : [...feats, x]).join(',') });
  return (
    <div>
      <div className="filter-group">
        <span className="label">Categoria</span>
        <div className="row wrap">
          {[['', 'Todas'], ['car', 'Carros'], ['motorcycle', 'Motos']].map(([k, l]) => <button key={k} className={`chip ${(f.category ?? '') === k ? 'on' : ''}`} aria-pressed={(f.category ?? '') === k} onClick={() => set({ category: k, brand: '', model: '' })}>{l}</button>)}
        </div>
      </div>
      <div className="filter-group">
        <Field label="Marca"><select className="select" value={f.brand ?? ''} onChange={(e) => set({ brand: e.target.value, model: '' })}><option value="">Todas</option>{brandNames.map((b) => <option key={b}>{b}</option>)}</select></Field>
        <Field label="Modelo"><select className="select" value={f.model ?? ''} disabled={!f.brand} onChange={(e) => set({ model: e.target.value })}><option value="">Todos</option>{models.map((m) => <option key={m}>{m}</option>)}</select></Field>
      </div>
      <div className="filter-group">
        <div className="form-grid two">
          <Field label="Ano de"><input className="input" inputMode="numeric" placeholder="2015" value={f.yearMin ?? ''} onChange={(e) => set({ yearMin: e.target.value.replace(/\D/g, '').slice(0, 4) })} /></Field>
          <Field label="até"><input className="input" inputMode="numeric" placeholder="2025" value={f.yearMax ?? ''} onChange={(e) => set({ yearMax: e.target.value.replace(/\D/g, '').slice(0, 4) })} /></Field>
          <Field label="Preço mín. (R$)"><input className="input" inputMode="numeric" value={toReais(f.priceMin)} onChange={(e) => set({ priceMin: toCents(e.target.value) })} /></Field>
          <Field label="Preço máx. (R$)"><input className="input" inputMode="numeric" value={toReais(f.priceMax)} onChange={(e) => set({ priceMax: toCents(e.target.value) })} /></Field>
        </div>
        <Field label="Quilometragem máxima"><input className="input" inputMode="numeric" placeholder="ex.: 60000" value={f.mileageMax ?? ''} onChange={(e) => set({ mileageMax: e.target.value.replace(/\D/g, '') })} /></Field>
      </div>
      <div className="filter-group">
        <Field label="Combustível"><select className="select" value={f.fuel ?? ''} onChange={(e) => set({ fuel: e.target.value })}><option value="">Todos</option>{Object.entries(L.fuel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Câmbio"><select className="select" value={f.transmission ?? ''} onChange={(e) => set({ transmission: e.target.value })}><option value="">Todos</option>{Object.entries(L.transmission).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      </div>
      <div className="filter-group">
        <Field label="Localização"><select className="select" value={f.city ? `${f.city}|${f.state ?? ''}` : ''} onChange={(e) => { const [city, state] = e.target.value.split('|'); set({ city: city ?? '', state: state ?? '' }); }}><option value="">Todo o Brasil</option>{facets?.cities.map((c) => <option key={c.city + c.state} value={`${c.city}|${c.state}`}>{c.city}/{c.state} ({c.count})</option>)}</select></Field>
        <Field label="Loja anunciante"><select className="select" value={f.storeId ?? ''} onChange={(e) => set({ storeId: e.target.value })}><option value="">Todas as lojas</option>{stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
      </div>
      {!!facets?.features.length && (
        <div className="filter-group">
          <span className="label">Características</span>
          {facets.features.map((x) => <label key={x} className="check"><input type="checkbox" checked={feats.includes(x)} onChange={() => toggleFeat(x)} />{x}</label>)}
        </div>
      )}
    </div>
  );
}

export default function Explore() {
  const [sp, setSp] = useSearchParams();
  const [f, setF] = useState<F>(() => Object.fromEntries(KEYS.map((k) => [k, sp.get(k) ?? '']).filter(([, v]) => v)));
  const [page, setPage] = useState(Number(sp.get('page')) || 1);
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [sheet, setSheet] = useState(false);
  const dq = useDebounced(f, 400);
  const facets = useFetch<Facets>('/market/facets');
  const stores = useFetch<{ stores: Store[] }>('/market/stores');

  // Sincroniza URL ↔ filtros (links compartilháveis; botão voltar funciona).
  useEffect(() => {
    const n = new URLSearchParams();
    Object.entries(dq).forEach(([k, v]) => v && n.set(k, v));
    if (page > 1) n.set('page', String(page));
    if (n.toString() !== sp.toString()) setSp(n, { replace: true });
  }, [dq, page]); // eslint-disable-line

  const set = (p: F) => { setF((cur) => Object.fromEntries(Object.entries({ ...cur, ...p }).filter(([, v]) => v !== ''))); setPage(1); };
  const query = useMemo(() => ({ ...dq, sort: dq.sort || 'recent', page, pageSize: PAGE_SIZE }), [dq, page]);
  const res = useFetch<{ total: number; items: Vehicle[] }>('/market/vehicles', query);
  const active = Object.keys(f).filter((k) => k !== 'sort' && f[k]).length;

  return (
    <div>
      <div className="page-head">
        <h1>Explorar</h1>
        <div className="toggle-view"><Tabs value={view} onChange={setView} items={[{ id: 'grid', label: 'Grade' }, { id: 'list', label: 'Lista' }]} /></div>
      </div>
      <form className="searchbar" role="search" onSubmit={(e) => e.preventDefault()} style={{ marginBottom: 12 }}>
        <input className="input" type="search" aria-label="Buscar marca, modelo ou cor" placeholder="Buscar marca, modelo ou cor" value={f.q ?? ''} onChange={(e) => set({ q: e.target.value })} />
        <button type="button" className="btn btn-ghost filter-btn" onClick={() => setSheet(true)} aria-label="Filtros"><Icon name="filter" size={18} />{active > 0 && <span className="dot">{active}</span>}</button>
      </form>
      <div className="explore-layout">
        <aside className="filters-panel card" aria-label="Filtros">
          <div className="row between"><h3>Filtros</h3>{active > 0 && <button className="link-btn" onClick={() => { setF({}); setPage(1); }}>Limpar</button>}</div>
          <Filters f={f} set={set} facets={facets.data} stores={stores.data?.stores ?? []} />
        </aside>
        <section style={{ minWidth: 0 }}>
          <div className="row between wrap" style={{ marginBottom: 12 }}>
            <span className="muted small" aria-live="polite">{res.data ? `${num(res.data.total)} ${res.data.total === 1 ? 'veículo' : 'veículos'}` : ' '}</span>
            <label className="row small"><span className="sr">Ordenar por</span>
              <select className="select" style={{ minHeight: 40, width: 'auto' }} value={f.sort ?? 'recent'} onChange={(e) => set({ sort: e.target.value === 'recent' ? '' : e.target.value })}>
                {Object.entries(SORTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select></label>
          </div>
          {res.error && <ErrorBox msg={res.error} retry={res.reload} />}
          {res.loading && !res.data ? <VehicleSkeletons n={6} /> : res.data?.items.length ? (
            view === 'grid' ? <div style={{ opacity: res.loading ? .6 : 1 }}><VehicleGrid items={res.data.items} /></div>
              : <div className="list-view" style={{ opacity: res.loading ? .6 : 1 }}>{res.data.items.map((v) => <VehicleCard key={v.id} v={v} />)}</div>
          ) : !res.error && <Empty title="Nada encontrado" text="Tente remover alguns filtros." action={active > 0 ? <button className="btn" onClick={() => { setF({}); setPage(1); }}>Limpar filtros</button> : undefined} />}
          <Pager page={page} total={res.data?.total ?? 0} pageSize={PAGE_SIZE} onPage={(p) => { setPage(p); window.scrollTo({ top: 0 }); }} />
        </section>
      </div>
      {sheet && (
        <Modal title="Filtros" onClose={() => setSheet(false)}>
          <Filters f={f} set={set} facets={facets.data} stores={stores.data?.stores ?? []} />
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn btn-ghost grow" onClick={() => { setF({}); setPage(1); }}>Limpar</button>
            <button className="btn btn-primary grow" onClick={() => setSheet(false)}>Ver {res.data ? num(res.data.total) : ''} resultados</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
