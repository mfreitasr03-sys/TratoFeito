import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Badge, Empty, ErrorBox, PageLoading, useFetch } from '../../components/ui';
import { FavButton, useCompare, vehicleTitle, VehicleGrid } from '../../components/vehicle';
import { brl, km, L } from '../../lib/format';
import type { Vehicle } from '../../lib/types';
import { ContactModal, ReportModal, useRequireLogin, useShare } from './shared';

export default function VehicleDetail() {
  const { id } = useParams();
  const { data, loading, error, reload } = useFetch<{ vehicle: Vehicle & { store: NonNullable<Vehicle['store']> & { phone?: string; whatsapp?: string; description?: string } } }>(id ? `/market/vehicles/${id}` : null);
  const sim = useFetch<{ items: Vehicle[] }>(id ? `/market/vehicles/${id}/similar` : null);
  const cmp = useCompare();
  const share = useShare();
  const requireLogin = useRequireLogin();
  const [contact, setContact] = useState(false);
  const [report, setReport] = useState(false);
  const [idx, setIdx] = useState(0);
  const track = useRef<HTMLDivElement>(null);
  useEffect(() => { setIdx(0); track.current?.scrollTo({ left: 0 }); }, [id]);

  if (loading && !data) return <PageLoading />;
  if (error || !data) return <div className="col"><ErrorBox msg={error ?? 'Anúncio não encontrado'} retry={reload} /><Link to="/explorar" className="btn">Voltar à busca</Link></div>;
  const v = data.vehicle;
  const title = vehicleTitle(v);
  const photos = v.photos?.length ? v.photos.map((p) => p.url) : v.coverUrl ? [v.coverUrl] : [];
  const goto = (i: number) => { setIdx(i); const t = track.current; if (t) t.scrollTo({ left: i * t.clientWidth, behavior: 'smooth' }); };
  const wa = v.store.whatsapp?.replace(/\D/g, '');
  const specs: [string, string][] = [
    ['Ano', `${v.manufactureYear}/${v.modelYear}`], ['Quilometragem', km(v.mileage)], ['Combustível', L.fuel[v.fuel] ?? v.fuel], ['Câmbio', L.transmission[v.transmission] ?? v.transmission],
    ['Motor', v.engine ?? '—'], ['Cor', v.color ?? '—'], ['Categoria', L.category[v.category]], ['Local', v.city ? `${v.city}${v.state ? '/' + v.state : ''}` : '—'],
  ];
  return (
    <div className="detail-page">
      <div className="detail">
        <div className="col">
          <div className="gallery">
            {photos.length ? (
              <div className="gallery-track" ref={track} onScroll={(e) => { const t = e.currentTarget; setIdx(Math.round(t.scrollLeft / t.clientWidth)); }} tabIndex={0} aria-label="Fotos do veículo">
                {photos.map((u, i) => <div key={u}><img src={u} alt={`${title} — foto ${i + 1}`} loading={i ? 'lazy' : 'eager'} /></div>)}
              </div>
            ) : <div className="vcard-img" style={{ aspectRatio: '16/10' }}><div className="ph"><Icon name={v.category === 'motorcycle' ? 'moto' : 'car'} size={80} /></div></div>}
            <FavButton id={v.id} initial={v.isFavorite} />
            {photos.length > 1 && <span className="gallery-count">{idx + 1}/{photos.length}</span>}
          </div>
          {photos.length > 1 && <div className="thumbs">{photos.map((u, i) => <button key={u} className={i === idx ? 'on' : ''} onClick={() => goto(i)} aria-label={`Foto ${i + 1}`}><img src={u} alt="" /></button>)}</div>}

          <section className="card detail-head only-mobile-block">
            <h1>{title}</h1>
          </section>
          <dl className="specs">{specs.map(([k, val]) => <div className="spec" key={k}><dt>{k}</dt><dd>{val}</dd></div>)}</dl>
          {v.description && <section className="card"><h3 style={{ marginBottom: 8 }}>Descrição</h3><p style={{ whiteSpace: 'pre-wrap' }}>{v.description}</p></section>}
          {!!v.features.length && <section className="card"><h3 style={{ marginBottom: 10 }}>Características</h3><div className="row wrap">{v.features.map((f) => <Badge key={f} tone="green"><Icon name="check" size={12} />{f}</Badge>)}</div></section>}
        </div>

        <aside className="detail-side col">
          <section className="card col">
            <div><h1>{title}</h1><div className="muted">{v.modelYear} · {km(v.mileage)}</div></div>
            <div className="price-big">{brl(v.priceCents)}</div>
            {v.status === 'reserved' && <div className="alert info">Este veículo está reservado. Você ainda pode falar com a loja.</div>}
            <div className="cta-bar">
              <div className="only-mobile grow"><div className="bold">{brl(v.priceCents)}</div><div className="xs muted truncate">{title}</div></div>
              <button className="btn btn-primary grow" onClick={() => requireLogin() && setContact(true)}><Icon name="chat" size={18} />Solicitar contato</button>
            </div>
            <div className="row wrap">
              <button className={`btn btn-sm ${cmp.has(v.id) ? 'btn-primary' : ''}`} aria-pressed={cmp.has(v.id)} onClick={() => cmp.toggle(v.id)}><Icon name={cmp.has(v.id) ? 'check' : 'compare'} size={16} />Comparar</button>
              <button className="btn btn-sm" onClick={() => share(v.id, title)}><Icon name="share" size={16} />Compartilhar</button>
              <button className="btn btn-sm btn-ghost" onClick={() => requireLogin() && setReport(true)}><Icon name="alert" size={16} />Denunciar</button>
            </div>
          </section>
          <section className="card col">
            <Link to={`/loja/${v.store.slug}`} className="row" style={{ color: 'inherit', textDecoration: 'none' }}>
              <Avatar name={v.store.name} src={v.store.logoUrl} /><div className="grow"><div className="bold truncate">{v.store.name}</div><div className="xs muted">{v.store.city}{v.store.state ? `/${v.store.state}` : ''}</div></div><Icon name="chevron" size={18} />
            </Link>
            {v.store.description && <p className="small muted">{v.store.description}</p>}
            <div className="row wrap">
              {v.store.phone && <a className="btn btn-sm btn-ghost" href={`tel:${v.store.phone.replace(/[^\d+]/g, '')}`}><Icon name="phone" size={16} />Ligar</a>}
              {wa && <a className="btn btn-sm btn-green" target="_blank" rel="noopener noreferrer" href={`https://wa.me/${wa.startsWith('55') ? wa : '55' + wa}?text=${encodeURIComponent(`Olá! Vi o ${title} no Trato Feito.`)}`}>WhatsApp</a>}
            </div>
          </section>
        </aside>
      </div>
      {!!sim.data?.items.length && <section className="section"><div className="section-head"><h2>Veículos semelhantes</h2></div><VehicleGrid items={sim.data.items} /></section>}
      {!sim.data?.items.length && !sim.loading && null}
      {contact && <ContactModal vehicleId={v.id} title={title} onClose={() => setContact(false)} />}
      {report && <ReportModal vehicleId={v.id} onClose={() => setReport(false)} />}
    </div>
  );
}
