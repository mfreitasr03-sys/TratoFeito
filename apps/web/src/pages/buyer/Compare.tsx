import { useEffect, useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Empty, ErrorBox, PageLoading, useFetch } from '../../components/ui';
import { useCompare, vehicleTitle } from '../../components/vehicle';
import { brl, km, L } from '../../lib/format';
import type { Vehicle } from '../../lib/types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function Compare() {
  const [sp, setSp] = useSearchParams();
  const cmp = useCompare();
  const nav = useNavigate();
  const fromUrl = (sp.get('ids') ?? '').split(',').map((s) => s.trim()).filter((s) => UUID.test(s)).slice(0, 4);
  const ids = fromUrl.length ? fromUrl : cmp.ids;
  const key = ids.join(',');

  // Mantém URL compartilhável quando a seleção vem do estado salvo.
  useEffect(() => { if (!fromUrl.length && ids.length) setSp({ ids: key }, { replace: true }); }, [key]); // eslint-disable-line

  const { data, loading, error, reload } = useFetch<{ items: Vehicle[] }>(ids.length >= 2 ? '/market/compare' : null, { ids: key });
  const items = data?.items ?? [];

  const best = useMemo(() => ({
    price: Math.min(...items.map((v) => v.priceCents)),
    mileage: Math.min(...items.map((v) => v.mileage)),
    year: Math.max(...items.map((v) => v.modelYear)),
  }), [items]);

  const remove = (id: string) => {
    const next = ids.filter((x) => x !== id);
    if (cmp.has(id)) cmp.toggle(id);
    if (next.length) setSp({ ids: next.join(',') }, { replace: true }); else nav('/explorar');
  };

  if (ids.length < 2) return <Empty icon="compare" title="Selecione 2 a 4 veículos" text="Use o botão Comparar nos cards para montar sua comparação lado a lado." action={<Link to="/explorar" className="btn btn-primary">Explorar veículos</Link>} />;
  if (loading && !data) return <PageLoading />;
  if (error || !data) return <ErrorBox msg={error ?? 'Falha ao carregar'} retry={reload} />;
  if (items.length < 2) return <Empty icon="alert" title="Veículos indisponíveis" text="Alguns anúncios selecionados não estão mais no ar." action={<button className="btn" onClick={() => { cmp.clear(); nav('/explorar'); }}>Escolher outros</button>} />;

  const cls = (ok: boolean) => (ok ? 'best' : '');
  const rows: { label: string; cell: (v: Vehicle) => React.ReactNode; hi?: (v: Vehicle) => boolean }[] = [
    { label: 'Preço', cell: (v) => brl(v.priceCents), hi: (v) => v.priceCents === best.price },
    { label: 'Ano', cell: (v) => `${v.manufactureYear}/${v.modelYear}`, hi: (v) => v.modelYear === best.year },
    { label: 'Quilometragem', cell: (v) => km(v.mileage), hi: (v) => v.mileage === best.mileage },
    { label: 'Motorização', cell: (v) => v.engine ?? '—' },
    { label: 'Câmbio', cell: (v) => L.transmission[v.transmission] ?? v.transmission },
    { label: 'Combustível', cell: (v) => L.fuel[v.fuel] ?? v.fuel },
    { label: 'Cor', cell: (v) => v.color ?? '—' },
    { label: 'Características', cell: (v) => v.features.length ? <span className="small">{v.features.join(' · ')}</span> : '—' },
    { label: 'Localização', cell: (v) => v.city ? `${v.city}${v.state ? '/' + v.state : ''}` : '—' },
    { label: 'Loja', cell: (v) => v.store ? <Link to={`/loja/${v.store.slug}`} className="row" style={{ gap: 8 }}><Avatar name={v.store.name} src={v.store.logoUrl} /><span>{v.store.name}</span></Link> : '—' },
  ];

  return (
    <div>
      <div className="page-head"><h1>Comparar veículos</h1><span className="muted small">Verde = melhor valor</span></div>
      <div className="table-wrap card" style={{ padding: 0 }}>
        <table className="cmp-table">
          <thead>
            <tr>
              <th scope="col"><span className="sr">Campo</span></th>
              {items.map((v) => (
                <th key={v.id} scope="col">
                  <Link to={`/veiculo/${v.id}`} style={{ color: 'inherit', textDecoration: 'none' }}>
                    {v.coverUrl ? <img src={v.coverUrl} alt={vehicleTitle(v)} style={{ width: '100%', aspectRatio: '4/3', objectFit: 'cover', borderRadius: 10, marginBottom: 8 }} />
                      : <div className="vcard-img" style={{ aspectRatio: '4/3', marginBottom: 8 }}><div className="ph"><Icon name={v.category === 'motorcycle' ? 'moto' : 'car'} size={40} /></div></div>}
                    <div className="bold">{vehicleTitle(v)}</div>
                  </Link>
                  <button className="link-btn xs" onClick={() => remove(v.id)}>Remover</button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <th scope="row">{r.label}</th>
                {items.map((v) => <td key={v.id} className={r.hi ? cls(r.hi(v)) : ''}>{r.cell(v)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
