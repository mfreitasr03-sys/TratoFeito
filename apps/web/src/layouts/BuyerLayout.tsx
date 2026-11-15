import { Link, Outlet } from 'react-router-dom';
import { CompareBar } from '../components/vehicle';
import { Brand } from '../components/ui';
import { useSession } from '../lib/session';
import { Bell, EnvMenu, TabBar, TopNav, type NavItem } from './shared';

export function BuyerLayout() {
  const { me, summary } = useSession();
  const items: NavItem[] = [
    { to: '/', label: 'Início', icon: 'home', end: true },
    { to: '/explorar', label: 'Explorar', icon: 'compass' },
    { to: '/favoritos', label: 'Favoritos', icon: 'heart' },
    { to: '/conversas', label: 'Conversas', icon: 'chat', dot: summary.unreadMessages },
    { to: '/perfil', label: 'Perfil', icon: 'user' },
  ];
  return (
    <div className="buyer">
      <header className="topbar">
        <Brand to="/" />
        <TopNav items={items} />
        <div className="top-actions">
          {me ? <><Bell to="/notificacoes" /><EnvMenu current="buyer" /></> : <Link to="/entrar" className="btn btn-sm" style={{ background: '#fff' }}>Entrar</Link>}
        </div>
      </header>
      <main className="container has-tabbar"><Outlet /></main>
      <CompareBar />
      <TabBar items={items} />
    </div>
  );
}
