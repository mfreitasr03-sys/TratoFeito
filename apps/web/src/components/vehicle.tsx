import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { brl, km, L } from '../lib/format';
import { useSession } from '../lib/session';
import type { Vehicle } from '../lib/types';
import { Icon } from './Icon';
import { Avatar, Badge, errMsg, useToast } from './ui';

/* ---------- Comparação (estado global, até 4 veículos) ---------- */
interface CmpCtx { ids: string[]; has: (id: string) => boolean; toggle: (id: string) => void; clear: () => void }
const Cmp = createContext<CmpCtx>({ ids: [], has: () => false, toggle: () => {}, clear: () => {} });
export const useCompare = () => useContext(Cmp);
const KEY = 'tf.compare';
export function CompareProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [ids, setIds] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { return []; } });
  useEffect(() => { try { localStorage.setItem(KEY, JSON.stringify(ids)); } catch { /* ok */ } }, [ids]);
  const toggle = useCallback((id: string) => {
    setIds((cur) => {
      if (cur.includes(id)) return cur.filter((x) => x !== id);
      if (cur.length >= 4) { toast('Compare até 4 veículos por vez', 'error'); return cur; }
      return [...cur, id];
    });
  }, [toast]);
  return <Cmp.Provider value={{ ids, has: (id) => ids.includes(id), toggle, clear: () => setIds([]) }}>{children}</Cmp.Provider>;
}

export function CompareBar() {
  const { ids, clear } = useCompare();
  const nav = useNavigate();
  const loc = useLocation();
  if (!ids.length || loc.pathname === '/comparar') return null;
  return (
    <div className="compare-bar" role="region" aria-label="Comparação de veículos">
      <Icon name="compare" size={20} />
      <div className="grow"><b>{ids.length} {ids.length === 1 ? 'veículo' : 'veículos'}</b><div className="xs" style={{ opacity: .75 }}>{ids.length < 2 ? 'Selecione mais um para comparar' : 'Pronto para comparar'}</div></div>
      <button className="btn btn-sm" onClick={clear}>Limpar</button>
      <button className="btn btn-sm btn-green" disabled={ids.length < 2} onClick={() => nav(`/comparar?ids=${ids.join(',')}`)}>Comparar</button>
    </div>
  );
}

/* ---------- Favoritar ---------- */
export function useFavorite(id: string, initial?: boolean) {
  const { me } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  const toast = useToast();
  const [on, setOn] = useState(!!initial);
  useEffect(() => setOn(!!initial), [initial]);
  const toggle = async () => {
    if (!me) { nav('/entrar', { state: { from: loc.pathname + loc.search } }); return; }
    const next = !on; setOn(next);
    try {
      await api(`/me/favorites/${id}`, { method: next ? 'PUT' : 'DELETE' });
      toast(next ? 'Salvo nos favoritos' : 'Removido dos favoritos', 'success');
    } catch (e) { setOn(!next); toast(errMsg(e), 'error'); }
  };
  return { on, toggle };
}

export function FavButton({ id, initial, onChange }: { id: string; initial?: boolean; onChange?: (on: boolean) => void }) {
  const { on, toggle } = useFavorite(id, initial);
  return (
    <button className={`fav-btn ${on ? 'on' : ''}`} aria-pressed={on} aria-label={on ? 'Remover dos favoritos' : 'Favoritar'}
      onClick={async (e) => { e.preventDefault(); e.stopPropagation(); await toggle(); onChange?.(!on); }}>
      <Icon name="heart" size={20} />
    </button>
  );
}

/* ---------- Card de veículo ---------- */
export const vehicleTitle = (v: Pick<Vehicle, 'brand' | 'model' | 'version'>) => `${v.brand} ${v.model}${v.version ? ` ${v.version}` : ''}`;

export function VehicleCard({ v, showReasons, selectable = true, footer }: { v: Vehicle; showReasons?: boolean; selectable?: boolean; footer?: ReactNode }) {
  const cmp = useCompare();
  return (
    <article className="vcard">
      <Link to={`/veiculo/${v.id}`} className="vcard-img" aria-label={`Ver ${vehicleTitle(v)}`}>
        {v.coverUrl ? <img src={v.coverUrl} alt={vehicleTitle(v)} loading="lazy" /> : <div className="ph"><Icon name={v.category === 'motorcycle' ? 'moto' : 'car'} size={56} /></div>}
      </Link>
      <FavButton id={v.id} initial={v.isFavorite} />
      {selectable && (
        <button className={`chip cmp-btn ${cmp.has(v.id) ? 'on' : ''}`} style={{ minHeight: 30, padding: '4px 10px', fontSize: 12 }} aria-pressed={cmp.has(v.id)} onClick={() => cmp.toggle(v.id)}>
          <Icon name={cmp.has(v.id) ? 'check' : 'compare'} size={14} />Comparar
        </button>
      )}
      {v.status === 'reserved' && <span className="ribbon"><Badge tone="amber">Reservado</Badge></span>}
      <div className="vcard-body">
        <Link to={`/veiculo/${v.id}`} className="vcard-title truncate" style={{ color: 'inherit', textDecoration: 'none' }}>{vehicleTitle(v)}</Link>
        <div className="vcard-price">{brl(v.priceCents)}</div>
        {v.priceChangeCents ? <div className={v.priceChangeCents < 0 ? 'price-drop' : 'price-up'}>{v.priceChangeCents < 0 ? '▼ Baixou' : '▲ Subiu'} {brl(Math.abs(v.priceChangeCents))}</div> : null}
        <div className="vcard-meta">
          <span>{v.modelYear}</span><span>{km(v.mileage)}</span><span>{L.fuel[v.fuel] ?? v.fuel}</span><span>{L.transmission[v.transmission] ?? v.transmission}</span>
        </div>
        {v.city && <div className="vcard-sub"><Icon name="pin" size={13} style={{ verticalAlign: '-2px' }} /> {v.city}{v.state ? `/${v.state}` : ''}</div>}
        {showReasons && v.reasons?.length ? <div className="reasons"><Icon name="zap" size={14} /><span>{v.reasons.slice(0, 2).join(' · ')}</span></div> : null}
        {v.store && (
          <Link to={`/loja/${v.store.slug}`} className="vcard-store" style={{ textDecoration: 'none' }}>
            <Avatar name={v.store.name} src={v.store.logoUrl} /><span className="truncate">{v.store.name}</span>
          </Link>
        )}
        {footer}
      </div>
    </article>
  );
}

export function VehicleGrid({ items, showReasons }: { items: Vehicle[]; showReasons?: boolean }) {
  return <div className="vgrid">{items.map((v) => <VehicleCard key={v.id} v={v} showReasons={showReasons} />)}</div>;
}
export function VehicleSkeletons({ n = 6 }: { n?: number }) {
  return <div className="vgrid">{Array.from({ length: n }, (_, i) => <div key={i} className="skeleton" style={{ height: 300 }} />)}</div>;
}
