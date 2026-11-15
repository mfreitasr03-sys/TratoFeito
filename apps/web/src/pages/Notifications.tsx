import { Link, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../components/Icon';
import { Empty, ErrorBox, PageLoading, errMsg, useFetch, useToast } from '../components/ui';
import { api } from '../lib/api';
import { ago } from '../lib/format';
import { useSession } from '../lib/session';

interface N { id: string; type: string; title: string; body?: string | null; data: Record<string, any>; storeId?: string | null; readAt?: string | null; createdAt: string }

const ICON: Record<string, IconName> = { new_message: 'chat', new_lead: 'users', lead_assigned: 'users', team_invite: 'mail', listing_moderated: 'shield', listing_reported: 'alert', store_new_vehicle: 'car' };

/** Destino de cada notificação, derivado dos dados reais gravados pelo backend. */
function target(n: N): string | null {
  const d = n.data ?? {};
  if (d.conversationId) return n.storeId ? `/lojista/conversas/${d.conversationId}` : `/conversas/${d.conversationId}`;
  if (d.leadId) return `/lojista/leads/${d.leadId}`;
  if (d.vehicleId && !n.storeId) return `/veiculo/${d.vehicleId}`;
  if (n.type === 'listing_moderated' || n.type === 'listing_reported') return '/lojista/estoque';
  return null;
}

export default function Notifications() {
  const { data, loading, error, reload } = useFetch<{ notifications: N[] }>('/me/notifications');
  const { refreshSummary } = useSession();
  const toast = useToast();
  const nav = useNavigate();
  const list = data?.notifications ?? [];
  const unread = list.filter((n) => !n.readAt).length;

  const markRead = async (ids?: string[]) => {
    try { await api('/me/notifications/read', { body: ids ? { ids } : {} }); await reload(); refreshSummary(); }
    catch (e) { toast(errMsg(e), 'error'); }
  };
  const open = async (n: N) => {
    const to = target(n);
    if (!n.readAt) await markRead([n.id]);
    if (to) nav(to);
  };

  if (loading && !data) return <PageLoading />;
  return (
    <div className="container">
      <div className="page-head">
        <div><h1>Notificações</h1><p className="muted small">{unread ? `${unread} não lida${unread > 1 ? 's' : ''}` : 'Tudo em dia'}</p></div>
        {unread > 0 && <button className="btn btn-ghost btn-sm" onClick={() => markRead()}><Icon name="check" size={16} />Marcar todas como lidas</button>}
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {!error && !list.length && <Empty icon="bell" title="Nenhuma notificação" text="Novos leads, mensagens e avisos de anúncios aparecem aqui." action={<Link className="btn btn-primary" to="/">Explorar veículos</Link>} />}
      {list.length > 0 && (
        <div className="card flush">
          {list.map((n) => (
            <button key={n.id} className={`n-item ${n.readAt ? '' : 'unread'}`} onClick={() => open(n)}>
              <span className="n-ic"><Icon name={ICON[n.type] ?? 'bell'} size={20} /></span>
              <span className="n-body">
                <span className="row between"><b>{n.title}</b><span className="small muted">{ago(n.createdAt)}</span></span>
                {n.body && <p className="small muted">{n.body}</p>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
