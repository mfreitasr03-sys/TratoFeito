import { Link } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Empty, ErrorBox, useFetch } from '../../components/ui';
import { VehicleGrid, VehicleSkeletons } from '../../components/vehicle';
import { useSession } from '../../lib/session';
import type { Store, Vehicle } from '../../lib/types';

export default function Home() {
  const { me } = useSession();
  const feed = useFetch<{ personalized: boolean; items: Vehicle[] }>('/market/feed', { limit: 24 });
  const stores = useFetch<{ stores: (Store & { vehiclesCount: number })[] }>('/market/stores');
  return (
    <div className="col" style={{ gap: 20 }}>
      <section className="hero">
        <div>
          <h1 style={{ color: '#fff' }}>{me ? `Olá, ${me.user.name.split(' ')[0]}!` : 'Encontre o veículo certo.'}</h1>
          <p>{me ? 'Seu feed é ajustado pelos seus favoritos, buscas e preferências.' : 'Carros e motos de lojas reais, com conversa direta com o lojista.'}</p>
        </div>
        <div className="row wrap">
          <Link to="/descobrir" className="btn btn-green"><Icon name="flame" size={18} />Descobrir por swipe</Link>
          <Link to="/explorar" className="btn"><Icon name="search" size={18} />Buscar</Link>
        </div>
      </section>

      <nav className="chips" aria-label="Categorias">
        <Link className="chip" to="/explorar?category=car"><Icon name="car" size={16} />Carros</Link>
        <Link className="chip" to="/explorar?category=motorcycle"><Icon name="moto" size={16} />Motos</Link>
        <Link className="chip" to="/explorar?sort=price_asc">Menor preço</Link>
        <Link className="chip" to="/explorar?fuel=electric">Elétricos</Link>
        <Link className="chip" to="/explorar?transmission=automatic">Automáticos</Link>
      </nav>

      <section>
        <div className="section-head"><h2>{feed.data?.personalized ? 'Para você' : 'Recém-chegados'}</h2><Link to="/explorar" className="small">Ver tudo</Link></div>
        {feed.error && <ErrorBox msg={feed.error} retry={feed.reload} />}
        {feed.loading ? <VehicleSkeletons /> : feed.data?.items.length ? <VehicleGrid items={feed.data.items} showReasons /> : !feed.error && <Empty icon="car" title="Nenhum veículo disponível agora" text="Volte em breve: as lojas publicam novidades todos os dias." />}
      </section>

      {!!stores.data?.stores.length && (
        <section>
          <div className="section-head"><h2>Lojas em destaque</h2></div>
          <div className="chips" style={{ gap: 12 }}>
            {stores.data.stores.slice(0, 12).map((s) => (
              <Link key={s.id} to={`/loja/${s.slug}`} className="card store-tile">
                <Avatar name={s.name} src={s.logoUrl} />
                <div className="truncate bold">{s.name}</div>
                <div className="xs muted">{s.vehiclesCount} veículos{s.city ? ` · ${s.city}` : ''}</div>
              </Link>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
