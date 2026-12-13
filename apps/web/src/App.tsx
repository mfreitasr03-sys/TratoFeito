import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { PageLoading } from './components/ui';
import { useSession } from './lib/session';
import { BuyerLayout } from './layouts/BuyerLayout';
import { SellerLayout } from './layouts/SellerLayout';
import { AdminLayout } from './layouts/AdminLayout';

// Cada tela é carregada sob demanda (code splitting por ambiente).
const page = (loader: () => Promise<{ default: React.ComponentType }>) => lazy(loader);

const Login = page(() => import('./pages/Login'));
const Register = page(() => import('./pages/Register'));
const ForgotPassword = page(() => import('./pages/ForgotPassword'));
const ResetPassword = page(() => import('./pages/ResetPassword'));
const ConfirmEmail = page(() => import('./pages/ConfirmEmail'));
const Notifications = page(() => import('./pages/Notifications'));

// Comprador (B2C)
const Home = page(() => import('./pages/buyer/Home'));
const Discover = page(() => import('./pages/buyer/Discover'));
const Explore = page(() => import('./pages/buyer/Explore'));
const VehicleDetail = page(() => import('./pages/buyer/VehicleDetail'));
const StoreProfile = page(() => import('./pages/buyer/StoreProfile'));
const Favorites = page(() => import('./pages/buyer/Favorites'));
const Compare = page(() => import('./pages/buyer/Compare'));
const BuyerChats = page(() => import('./pages/buyer/Chats'));
const Profile = page(() => import('./pages/buyer/Profile'));

// Lojista (B2B)
const Onboarding = page(() => import('./pages/seller/Onboarding'));
const Dashboard = page(() => import('./pages/seller/Dashboard'));
const Inventory = page(() => import('./pages/seller/Inventory'));
const VehicleForm = page(() => import('./pages/seller/VehicleForm'));
const Leads = page(() => import('./pages/seller/Leads'));
const Pipeline = page(() => import('./pages/seller/Pipeline'));
const SellerChats = page(() => import('./pages/seller/Chats'));
const More = page(() => import('./pages/seller/More'));
const Team = page(() => import('./pages/seller/Team'));
const Reports = page(() => import('./pages/seller/Reports'));
const Indicators = page(() => import('./pages/seller/Indicators'));
const Radar = page(() => import('./pages/seller/Radar'));
const ResearchProjects = page(() => import('./pages/seller/ResearchProjects'));
const ResearchProjectDetail = page(() => import('./pages/seller/ResearchProjectDetail'));
const ResearchTargets = page(() => import('./pages/seller/ResearchTargets').then((m) => ({ default: m.ResearchTargets })));
const ResearchTargetCreate = page(() => import('./pages/seller/ResearchTargets').then((m) => ({ default: () => <m.ResearchTargetFormPage mode="create" /> })));
const ResearchTargetEdit = page(() => import('./pages/seller/ResearchTargets').then((m) => ({ default: () => <m.ResearchTargetFormPage mode="edit" /> })));
const ResearchAgents = page(() => import('./pages/seller/ResearchAgents').then((m) => ({ default: m.ResearchAgents })));
const ResearchAgentCreate = page(() => import('./pages/seller/ResearchAgents').then((m) => ({ default: () => <m.ResearchAgentFormPage mode="create" /> })));
const ResearchAgentEdit = page(() => import('./pages/seller/ResearchAgents').then((m) => ({ default: () => <m.ResearchAgentFormPage mode="edit" /> })));
const ResearchRequests = page(() => import('./pages/seller/ResearchRequests').then((m) => ({ default: m.ResearchRequests })));
const ResearchRequestCreate = page(() => import('./pages/seller/ResearchRequests').then((m) => ({ default: m.ResearchRequestCreatePage })));
const ResearchRequestDetail = page(() => import('./pages/seller/ResearchRequests').then((m) => ({ default: m.ResearchRequestDetailPage })));
const ResearchProjectsPlaceholder = page(() =>
  import('./pages/seller/ResearchProjects').then((m) => ({ default: m.ResearchProjectsPlaceholder })));
const Credits = page(() => import('./pages/seller/Credits'));
const Billing = page(() => import('./pages/seller/Billing'));
const StoreSettings = page(() => import('./pages/seller/Settings'));

// Plataforma (admin)
const AdminOverview = page(() => import('./pages/admin/Overview'));
const AdminUsers = page(() => import('./pages/admin/Users'));
const AdminStores = page(() => import('./pages/admin/Stores'));
const AdminVehicles = page(() => import('./pages/admin/Vehicles'));
const AdminPlans = page(() => import('./pages/admin/Plans'));
const AdminSubscriptions = page(() => import('./pages/admin/Subscriptions'));
const AdminReports = page(() => import('./pages/admin/Reports'));
const AdminAudit = page(() => import('./pages/admin/Audit'));
const AdminCredits = page(() => import('./pages/admin/Credits'));
const AdminMarket = page(() => import('./pages/admin/MarketSources'));

/** Exige login; guarda para onde o usuário queria ir. */
function RequireAuth({ children }: { children?: ReactNode }) {
  const { me, loading } = useSession();
  const loc = useLocation();
  if (loading) return <PageLoading />;
  if (!me) return <Navigate to="/entrar" state={{ from: loc.pathname + loc.search }} replace />;
  return <>{children ?? <Outlet />}</>;
}

/** Exige um ambiente específico (a mesma conta pode ter vários). */
function RequireEnv({ env, children }: { env: 'seller' | 'admin'; children: ReactNode }) {
  const { me } = useSession();
  if (!me) return null;
  if (env === 'seller' && !me.environments.seller) return <Navigate to="/lojista/nova-loja" replace />;
  if (env === 'admin' && !me.environments.admin) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function ScrollTop() {
  const { pathname } = useLocation();
  useEffect(() => { window.scrollTo(0, 0); }, [pathname]);
  return null;
}

export function App() {
  return (
    <Suspense fallback={<PageLoading />}>
      <ScrollTop />
      <Routes>
        <Route path="/entrar" element={<Login />} />
        <Route path="/cadastro" element={<Register />} />
        <Route path="/esqueci-senha" element={<ForgotPassword />} />
        <Route path="/redefinir-senha" element={<ResetPassword />} />
        <Route path="/confirmar-email" element={<ConfirmEmail />} />

        {/* Comprador: navegação pública; ações exigem login dentro das telas */}
        <Route element={<BuyerLayout />}>
          <Route index element={<Home />} />
          <Route path="/descobrir" element={<Discover />} />
          <Route path="/explorar" element={<Explore />} />
          <Route path="/veiculo/:id" element={<VehicleDetail />} />
          <Route path="/loja/:slug" element={<StoreProfile />} />
          <Route path="/comparar" element={<Compare />} />
          <Route element={<RequireAuth />}>
            <Route path="/favoritos" element={<Favorites />} />
            <Route path="/conversas" element={<BuyerChats />} />
            <Route path="/conversas/:id" element={<BuyerChats />} />
            <Route path="/perfil" element={<Profile />} />
            <Route path="/notificacoes" element={<Notifications />} />
          </Route>
        </Route>

        {/* Lojista */}
        <Route element={<RequireAuth><SellerLayout /></RequireAuth>}>
          <Route path="/lojista/nova-loja" element={<Onboarding />} />
          <Route path="/lojista" element={<RequireEnv env="seller"><Dashboard /></RequireEnv>} />
          <Route path="/lojista/estoque" element={<RequireEnv env="seller"><Inventory /></RequireEnv>} />
          <Route path="/lojista/estoque/novo" element={<RequireEnv env="seller"><VehicleForm /></RequireEnv>} />
          <Route path="/lojista/estoque/:id" element={<RequireEnv env="seller"><VehicleForm /></RequireEnv>} />
          <Route path="/lojista/leads" element={<RequireEnv env="seller"><Leads /></RequireEnv>} />
          <Route path="/lojista/leads/:id" element={<RequireEnv env="seller"><Leads /></RequireEnv>} />
          <Route path="/lojista/pipeline" element={<RequireEnv env="seller"><Pipeline /></RequireEnv>} />
          <Route path="/lojista/conversas" element={<RequireEnv env="seller"><SellerChats /></RequireEnv>} />
          <Route path="/lojista/conversas/:id" element={<RequireEnv env="seller"><SellerChats /></RequireEnv>} />
          <Route path="/lojista/mais" element={<RequireEnv env="seller"><More /></RequireEnv>} />
          <Route path="/lojista/equipe" element={<RequireEnv env="seller"><Team /></RequireEnv>} />
          <Route path="/lojista/relatorios" element={<RequireEnv env="seller"><Reports /></RequireEnv>} />
          <Route path="/lojista/radar" element={<RequireEnv env="seller"><Radar /></RequireEnv>} />
          <Route path="/lojista/projetos" element={<RequireEnv env="seller"><ResearchProjects /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId" element={<RequireEnv env="seller"><ResearchProjectDetail /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/alvos" element={<RequireEnv env="seller"><ResearchTargets /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/alvos/novo" element={<RequireEnv env="seller"><ResearchTargetCreate /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/alvos/:targetId" element={<RequireEnv env="seller"><ResearchTargetEdit /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/agentes" element={<RequireEnv env="seller"><ResearchAgents /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/agentes/novo" element={<RequireEnv env="seller"><ResearchAgentCreate /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/agentes/:agentId" element={<RequireEnv env="seller"><ResearchAgentEdit /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos" element={<RequireEnv env="seller"><ResearchRequests /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/novo" element={<RequireEnv env="seller"><ResearchRequestCreate /></RequireEnv>} />
          <Route path="/lojista/projetos/:projectId/agentes/:agentId/pedidos/:requestId" element={<RequireEnv env="seller"><ResearchRequestDetail /></RequireEnv>} />
          <Route path="/lojista/projetos/*" element={<RequireEnv env="seller"><ResearchProjectsPlaceholder /></RequireEnv>} />
          <Route path="/lojista/creditos" element={<RequireEnv env="seller"><Credits /></RequireEnv>} />
          <Route path="/lojista/indicadores" element={<RequireEnv env="seller"><Indicators /></RequireEnv>} />
          <Route path="/lojista/assinatura" element={<RequireEnv env="seller"><Billing /></RequireEnv>} />
          <Route path="/lojista/configuracoes" element={<RequireEnv env="seller"><StoreSettings /></RequireEnv>} />
          <Route path="/lojista/notificacoes" element={<RequireEnv env="seller"><Notifications /></RequireEnv>} />
        </Route>

        {/* Administração da plataforma (camada separada do admin de loja) */}
        <Route element={<RequireAuth><RequireEnv env="admin"><AdminLayout /></RequireEnv></RequireAuth>}>
          <Route path="/admin" element={<AdminOverview />} />
          <Route path="/admin/usuarios" element={<AdminUsers />} />
          <Route path="/admin/lojas" element={<AdminStores />} />
          <Route path="/admin/anuncios" element={<AdminVehicles />} />
          <Route path="/admin/planos" element={<AdminPlans />} />
          <Route path="/admin/assinaturas" element={<AdminSubscriptions />} />
          <Route path="/admin/denuncias" element={<AdminReports />} />
          <Route path="/admin/mercado" element={<AdminMarket />} />
          <Route path="/admin/creditos" element={<AdminCredits />} />
          <Route path="/admin/auditoria" element={<AdminAudit />} />
        </Route>

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
