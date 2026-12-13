import { Link, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../../components/Icon';
import { Badge } from '../../components/ui';
import { L } from '../../lib/format';
import { researchNavItems } from '../../lib/research-navigation';
import { useSession } from '../../lib/session';

const links: { to: string; label: string; icon: IconName; min?: 'manager' }[] = [
  { to: '/lojista/equipe', label: 'Equipe', icon: 'users' },
  { to: '/lojista/relatorios', label: 'Relatórios', icon: 'file' },
  { to: '/lojista/radar', label: 'Radar de Mercado', icon: 'search' },
  // I5: entrada presente no código, oculta até a decisão de exposição (G-C.11).
  ...researchNavItems(),
  { to: '/lojista/creditos', label: 'Créditos', icon: 'tag' },
  { to: '/lojista/indicadores', label: 'Indicadores', icon: 'trend' },
  { to: '/lojista/assinatura', label: 'Assinatura', icon: 'card', min: 'manager' },
  { to: '/lojista/configuracoes', label: 'Configurações', icon: 'settings' },
  { to: '/lojista/notificacoes', label: 'Notificações', icon: 'bell' },
];

export default function More() {
  const { me, store, setStoreId, logout, summary } = useSession();
  const nav = useNavigate();
  const isSeller = store?.role === 'seller';
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Mais</h1>{store && <Badge>{L.role[store.role]}</Badge>}</div>
      <nav className="more-list" aria-label="Mais opções">
        {links.filter((l) => !(isSeller && l.min)).map((l) => (
          <Link key={l.to} to={l.to}><Icon name={l.icon} size={22} /><span className="grow">{l.label}</span>
            {l.icon === 'bell' && summary.unreadNotifications > 0 && <span className="dot">{summary.unreadNotifications}</span>}
            <Icon name="chevron" size={18} /></Link>
        ))}
      </nav>
      {me && me.stores.length > 1 && (
        <section className="card" aria-label="Trocar de loja">
          <div className="card-title"><h3>Trocar de loja</h3></div>
          <div className="col" style={{ gap: 8 }}>
            {me.stores.map((s) => (
              <button key={s.id} className={`btn ${store?.id === s.id ? 'btn-primary' : ''}`} onClick={() => { setStoreId(s.id); nav('/lojista'); }}>
                <Icon name="store" size={18} />{s.name}
              </button>
            ))}
          </div>
        </section>
      )}
      <section className="card" aria-label="Ambientes">
        <div className="card-title"><h3>Ambientes</h3></div>
        <div className="col" style={{ gap: 8 }}>
          <button className="btn" onClick={() => nav('/')}><Icon name="compass" size={18} />Ir para o ambiente Comprador</button>
          {me?.environments.admin && <button className="btn" onClick={() => nav('/admin')}><Icon name="shield" size={18} />Administração da plataforma</button>}
          <button className="btn btn-ghost" onClick={async () => { await logout(); nav('/'); }}><Icon name="logout" size={18} />Sair</button>
        </div>
      </section>
    </div>
  );
}
