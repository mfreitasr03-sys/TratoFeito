import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Empty, ErrorBox, PageLoading, useFetch, useToast, errMsg } from '../../components/ui';
import { vehicleTitle } from '../../components/vehicle';
import { api } from '../../lib/api';
import { brl, km, L } from '../../lib/format';
import { useSession } from '../../lib/session';
import type { Vehicle } from '../../lib/types';
import { ContactModal, useRequireLogin, useShare } from './shared';

const THRESHOLD = 110;

function SwipeCard({ v, dx, stamp }: { v: Vehicle; dx: number; stamp: boolean }) {
  return (
    <>
      {stamp && <>
        <div className="stamp like" style={{ opacity: Math.min(1, Math.max(0, dx / THRESHOLD)) }}>CURTI</div>
        <div className="stamp pass" style={{ opacity: Math.min(1, Math.max(0, -dx / THRESHOLD)) }}>PASSO</div>
      </>}
      <div className="vcard-img">
        {v.coverUrl ? <img src={v.coverUrl} alt={vehicleTitle(v)} draggable={false} /> : <div className="ph"><Icon name={v.category === 'motorcycle' ? 'moto' : 'car'} size={72} /></div>}
      </div>
      <div className="swipe-info">
        <div className="row between"><h2 className="truncate">{vehicleTitle(v)}</h2><span className="vcard-price">{brl(v.priceCents)}</span></div>
        <div className="vcard-meta"><span>{v.modelYear}</span><span>{km(v.mileage)}</span><span>{L.fuel[v.fuel] ?? v.fuel}</span><span>{L.transmission[v.transmission] ?? v.transmission}</span></div>
        <div className="vcard-sub truncate">{v.store?.name}{v.city ? ` · ${v.city}${v.state ? '/' + v.state : ''}` : ''}</div>
        {v.reasons?.length ? <div className="reasons"><Icon name="zap" size={14} /><span>{v.reasons[0]}</span></div> : null}
      </div>
    </>
  );
}

export default function Discover() {
  const { me } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const requireLogin = useRequireLogin();
  const share = useShare();
  const { data, loading, error, reload } = useFetch<{ items: Vehicle[] }>('/market/feed', { mode: 'swipe', limit: 20 });
  const [deck, setDeck] = useState<Vehicle[]>([]);
  const [dx, setDx] = useState(0);
  const [exit, setExit] = useState<null | 'like' | 'pass'>(null);
  const [drag, setDrag] = useState(false);
  const [contact, setContact] = useState<Vehicle | null>(null);
  const start = useRef<{ x: number; id: number } | null>(null);
  const moved = useRef(false);
  useEffect(() => { if (data) setDeck(data.items); }, [data]);

  const top = deck[0];
  const decide = useCallback(async (action: 'like' | 'pass') => {
    if (!top || exit) return;
    if (!requireLogin()) { setDx(0); return; }
    const v = top;
    setExit(action);
    setTimeout(() => { setDeck((d) => d.filter((x) => x.id !== v.id)); setExit(null); setDx(0); }, 220);
    try { await api('/me/swipes', { body: { vehicleId: v.id, action } }); if (action === 'like') toast('Salvo nos favoritos', 'success'); }
    catch (e) { toast(errMsg(e), 'error'); }
  }, [top, exit, requireLogin, toast]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input,textarea,select,[role=dialog]')) return;
      if (e.key === 'ArrowRight') decide('like'); else if (e.key === 'ArrowLeft') decide('pass');
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, [decide]);

  // Pré-carrega mais cards quando o baralho está acabando.
  useEffect(() => { if (data && deck.length === 0 && data.items.length) reload(); }, [deck.length]); // eslint-disable-line

  const onDown = (e: React.PointerEvent) => { if (exit) return; start.current = { x: e.clientX, id: e.pointerId }; moved.current = false; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); setDrag(true); };
  const onMove = (e: React.PointerEvent) => { if (start.current) { const d = e.clientX - start.current.x; if (Math.abs(d) > 6) moved.current = true; setDx(d); } };
  const onUp = () => {
    if (!start.current) return; start.current = null; setDrag(false);
    if (dx > THRESHOLD) decide('like'); else if (dx < -THRESHOLD) decide('pass'); else setDx(0);
  };

  if (loading && !deck.length) return <PageLoading />;
  const style = (): React.CSSProperties => {
    const x = exit ? (exit === 'like' ? 480 : -480) : dx;
    return { transform: `translateX(${x}px) rotate(${x / 22}deg)`, transition: drag ? 'none' : 'transform .22s var(--ease)', opacity: exit ? 0 : 1, cursor: drag ? 'grabbing' : 'grab' };
  };

  return (
    <div className="swipe-wrap">
      <div className="row between" style={{ marginBottom: 12 }}>
        <h1>Descobrir</h1>
        <Link to="/explorar" className="btn btn-ghost btn-sm"><Icon name="list" size={16} />Ver em lista</Link>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {!me && <div className="alert info" style={{ marginBottom: 12 }}>Entre na sua conta para salvar o que você curtir. <Link to="/entrar" state={{ from: '/descobrir' }}>Entrar</Link></div>}
      {top ? (
        <>
          <div className="deck" aria-live="polite">
            {deck[1] && <div className="swipe-card back"><SwipeCard v={deck[1]} dx={0} stamp={false} /></div>}
            <div className="swipe-card" style={style()} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
              onClick={() => { if (!moved.current) nav(`/veiculo/${top.id}`); }}>
              <SwipeCard v={top} dx={dx} stamp />
            </div>
          </div>
          <div className="swipe-actions">
            <button className="round big pass" aria-label="Descartar (←)" onClick={() => decide('pass')}><Icon name="close" size={30} /></button>
            <button className="round info" aria-label="Ver detalhes" onClick={() => nav(`/veiculo/${top.id}`)}><Icon name="info" size={24} /></button>
            <button className="round info" aria-label="Solicitar contato" onClick={() => requireLogin() && setContact(top)}><Icon name="chat" size={24} /></button>
            <button className="round info" aria-label="Compartilhar" onClick={() => share(top.id, vehicleTitle(top))}><Icon name="share" size={24} /></button>
            <button className="round big like" aria-label="Curtir (→)" onClick={() => decide('like')}><Icon name="heart" size={30} /></button>
          </div>
          <p className="center xs faint" style={{ marginTop: 10 }}>Arraste para os lados ou use as setas do teclado · {deck.length} no baralho</p>
        </>
      ) : !error && (
        <Empty icon="check" title="Você viu todos por enquanto" text="Novos veículos aparecem quando as lojas publicam. Que tal buscar com filtros?"
          action={<div className="row"><button className="btn" onClick={reload}>Atualizar</button><Link to="/explorar" className="btn btn-primary">Explorar</Link></div>} />
      )}
      {contact && <ContactModal vehicleId={contact.id} title={vehicleTitle(contact)} source="feed" onClose={() => setContact(null)} />}
    </div>
  );
}
