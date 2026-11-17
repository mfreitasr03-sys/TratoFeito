import { NavLink, Outlet } from 'react-router-dom';
import { Brand } from '../components/ui';
import { Bell, EnvMenu, Sidebar, type NavItem } from './shared';

export const adminNav: NavItem[] = [
  { to: '/admin', label: 'Visão geral', icon: 'chart', end: true },
  { to: '/admin/usuarios', label: 'Usuários', icon: 'users' },
  { to: '/admin/lojas', label: 'Empresas e lojas', icon: 'store' },
  { to: '/admin/anuncios', label: 'Anúncios', icon: 'car' },
  { to: '/admin/denuncias', label: 'Denúncias', icon: 'alert' },
  { to: '/admin/planos', label: 'Planos', icon: 'tag' },
  { to: '/admin/assinaturas', label: 'Assinaturas', icon: 'card' },
  { to: '/admin/mercado', label: 'Fontes de mercado', icon: 'trend' },
  { to: '/admin/creditos', label: 'Créditos', icon: 'tag' },
  { to: '/admin/auditoria', label: 'Auditoria', icon: 'history' },
];

export function AdminLayout() {
  return (
    <div className="admin seller">
      <header className="topbar">
        <Brand to="/admin" sub="Plataforma" />
        <div className="top-actions"><Bell to="/notificacoes" /><EnvMenu current="admin" /></div>
      </header>
      <div className="shell with-sidebar">
        <Sidebar groups={[{ items: adminNav }]} />
        <main className="container">
          <nav className="chips only-mobile" aria-label="Seções" style={{ marginBottom: 12 }}>
            {adminNav.map((i) => <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => `chip ${isActive ? 'on' : ''}`}>{i.label}</NavLink>)}
          </nav>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
