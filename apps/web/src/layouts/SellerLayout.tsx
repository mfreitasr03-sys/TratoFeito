import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { Brand } from '../components/ui';
import { researchNavItems } from '../lib/research-navigation';
import { useSession } from '../lib/session';
import { Bell, EnvMenu, Sidebar, TabBar, type NavItem } from './shared';

export const sellerMain: NavItem[] = [
  { to: '/lojista', label: 'Dashboard', icon: 'chart', end: true },
  { to: '/lojista/estoque', label: 'Estoque', icon: 'box' },
  { to: '/lojista/leads', label: 'Leads', icon: 'users' },
  { to: '/lojista/pipeline', label: 'Pipeline', icon: 'kanban' },
  { to: '/lojista/conversas', label: 'Conversas', icon: 'chat' },
  { to: '/lojista/mais', label: 'Mais', icon: 'more' },
];
const sellerMore: NavItem[] = [
  { to: '/lojista/equipe', label: 'Equipe', icon: 'users' },
  { to: '/lojista/relatorios', label: 'Relatórios', icon: 'file' },
  { to: '/lojista/radar', label: 'Radar de Mercado', icon: 'search' },
  // I5: entrada presente no código, oculta até a decisão de exposição (G-C.11).
  ...researchNavItems(),
  { to: '/lojista/creditos', label: 'Créditos', icon: 'tag' },
  { to: '/lojista/indicadores', label: 'Indicadores', icon: 'trend' },
  { to: '/lojista/assinatura', label: 'Assinatura', icon: 'card' },
  { to: '/lojista/configuracoes', label: 'Configurações', icon: 'settings' },
];

export function SellerLayout() {
  const { me, store } = useSession();
  const loc = useLocation();
  const onboarding = loc.pathname === '/lojista/nova-loja';
  if (me && !me.environments.seller && !onboarding) return <Navigate to="/lojista/nova-loja" replace />;
  const hasStore = !!store && !onboarding;
  return (
    <div className="seller">
      <header className="topbar">
        <Brand to={hasStore ? '/lojista' : '/'} sub={store?.name ?? 'Lojista'} />
        <div className="top-actions"><Bell to="/lojista/notificacoes" /><EnvMenu current="seller" /></div>
      </header>
      <div className={`shell ${hasStore ? 'with-sidebar' : ''}`}>
        {hasStore && <Sidebar groups={[{ items: sellerMain.slice(0, 5) }, { title: 'Gestão', items: sellerMore }]} />}
        <main className={`container ${hasStore ? 'has-tabbar' : ''}`}><Outlet /></main>
      </div>
      {hasStore && <TabBar items={sellerMain} />}
    </div>
  );
}
