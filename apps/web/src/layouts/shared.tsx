import { Link, NavLink, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icon';
import { Avatar, Brand, Dropdown } from '../components/ui';
import { useSession } from '../lib/session';

export interface NavItem { to: string; label: string; icon: IconName; end?: boolean; dot?: number }

/** Alternador de ambiente: a mesma conta, sem novo login. */
export function EnvMenu({ current }: { current: 'buyer' | 'seller' | 'admin' }) {
  const { me, store, setStoreId, logout } = useSession();
  const nav = useNavigate();
  if (!me) return null;
  return (
    <Dropdown label="Conta e ambientes" trigger={<Avatar name={me.user.name} src={me.user.avatarUrl} />}>
      {(close) => (
        <>
          <div className="menu-label">{me.user.name}</div>
          <div className="menu-label" style={{ paddingTop: 0, textTransform: 'none', letterSpacing: 0 }}>{me.user.email}</div>
          <div className="divider" />
          <div className="menu-label">Ambiente</div>
          <button className={current === 'buyer' ? 'on' : ''} onClick={() => { close(); nav('/'); }}><Icon name="compass" size={18} />Comprador</button>
          {me.environments.seller
            ? me.stores.map((s) => (
              <button key={s.id} className={current === 'seller' && store?.id === s.id ? 'on' : ''} onClick={() => { close(); setStoreId(s.id); nav('/lojista'); }}>
                <Icon name="store" size={18} /><span className="truncate">Lojista · {s.name}</span>
              </button>))
            : <button onClick={() => { close(); nav('/lojista/nova-loja'); }}><Icon name="plus" size={18} />Cadastrar minha loja</button>}
          {me.environments.admin && <button className={current === 'admin' ? 'on' : ''} onClick={() => { close(); nav('/admin'); }}><Icon name="shield" size={18} />Administração da plataforma</button>}
          <div className="divider" />
          <button onClick={() => { close(); nav('/perfil'); }}><Icon name="user" size={18} />Meu perfil</button>
          <button onClick={async () => { close(); await logout(); nav('/'); }}><Icon name="logout" size={18} />Sair</button>
        </>
      )}
    </Dropdown>
  );
}

export function Bell({ to }: { to: string }) {
  const { me, summary } = useSession();
  if (!me) return null;
  return (
    <Link to={to} className="icon-btn" aria-label={`Notificações${summary.unreadNotifications ? `, ${summary.unreadNotifications} novas` : ''}`}>
      <Icon name="bell" size={22} />{summary.unreadNotifications > 0 && <span className="dot">{summary.unreadNotifications > 9 ? '9+' : summary.unreadNotifications}</span>}
    </Link>
  );
}

export function TopNav({ items }: { items: NavItem[] }) {
  return <nav className="top-nav" aria-label="Principal">{items.map((i) => <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => (isActive ? 'active' : '')}>{i.label}</NavLink>)}</nav>;
}

export function TabBar({ items }: { items: NavItem[] }) {
  return (
    <nav className="tabbar" aria-label="Navegação">
      {items.map((i) => (
        <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => (isActive ? 'active' : '')}>
          <Icon name={i.icon} size={22} /><span>{i.label}</span>{!!i.dot && <span className="dot">{i.dot > 9 ? '9+' : i.dot}</span>}
        </NavLink>
      ))}
    </nav>
  );
}

export function Sidebar({ groups }: { groups: { title?: string; items: NavItem[] }[] }) {
  return (
    <aside className="sidebar" aria-label="Menu">
      {groups.map((g, gi) => (
        <div key={gi} style={{ display: 'contents' }}>
          {g.title && <div className="group">{g.title}</div>}
          {g.items.map((i) => (
            <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => (isActive ? 'active' : '')}>
              <Icon name={i.icon} size={20} />{i.label}{!!i.dot && <span className="dot">{i.dot}</span>}
            </NavLink>
          ))}
        </div>
      ))}
    </aside>
  );
}
export { Brand };
