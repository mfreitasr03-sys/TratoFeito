import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Empty, ErrorBox, Modal, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { VehicleGrid } from '../../components/vehicle';
import { api } from '../../lib/api';
import { num } from '../../lib/format';
import type { Store, Vehicle } from '../../lib/types';
import { useSession } from '../../lib/session';

interface Profile {
  store: Store & { address?: string | null; followersCount: number };
  isFollowing: boolean; shareProfile: boolean; vehicles: Vehicle[];
}

export default function StoreProfile() {
  const { slug } = useParams();
  const { me } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const { data, loading, error, reload } = useFetch<Profile>(slug ? `/market/stores/${slug}` : null);
  const [ask, setAsk] = useState(false);
  const [share, setShare] = useState(false);
  const [busy, setBusy] = useState(false);

  if (loading && !data) return <PageLoading />;
  if (error || !data) return <div className="col"><ErrorBox msg={error ?? 'Loja não encontrada'} retry={reload} /><Link to="/explorar" className="btn">Voltar à busca</Link></div>;
  const { store, isFollowing, vehicles } = data;
  const wa = store.whatsapp?.replace(/\D/g, '');

  const follow = async (shareProfile: boolean) => {
    setBusy(true);
    try {
      await api(`/me/following/${store.id}`, { method: 'PUT', body: { shareProfile } });
      toast(shareProfile ? 'Você segue a loja e ela vê seu perfil' : 'Você segue a loja (perfil privado)', 'success');
      setAsk(false); reload();
    } catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  const unfollow = async () => {
    setBusy(true);
    try { await api(`/me/following/${store.id}`, { method: 'DELETE' }); toast('Você deixou de seguir a loja', 'success'); reload(); }
    catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  const onFollowClick = () => {
    if (!me) { nav('/entrar', { state: { from: `/loja/${store.slug}` } }); return; }
    if (isFollowing) unfollow(); else { setShare(false); setAsk(true); }
  };

  return (
    <div>
      <section className="card col">
        <div className="profile-head">
          <Avatar name={store.name} src={store.logoUrl} size="lg" />
          <div className="grow" style={{ minWidth: 0 }}>
            <h1 className="truncate">{store.name}</h1>
            <div className="muted small"><Icon name="pin" size={13} style={{ verticalAlign: '-2px' }} /> {[store.city, store.state].filter(Boolean).join('/') || 'Localização não informada'}</div>
            <div className="xs muted">{num(store.followersCount)} {store.followersCount === 1 ? 'seguidor' : 'seguidores'} · {num(vehicles.length)} {vehicles.length === 1 ? 'veículo' : 'veículos'}</div>
          </div>
        </div>
        {store.description && <p className="small" style={{ whiteSpace: 'pre-wrap' }}>{store.description}</p>}
        {store.address && <p className="xs muted">{store.address}</p>}
        <div className="row wrap">
          <button className={`btn ${isFollowing ? '' : 'btn-primary'}`} disabled={busy} aria-pressed={isFollowing} onClick={onFollowClick}>
            <Icon name={isFollowing ? 'check' : 'plus'} size={18} />{isFollowing ? 'Seguindo' : 'Seguir loja'}
          </button>
          {isFollowing && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => follow(!data.shareProfile)}>
            <Icon name="lock" size={16} />{data.shareProfile ? 'Perfil visível à loja · tornar privado' : 'Perfil privado · compartilhar com a loja'}
          </button>}
          {store.phone && <a className="btn btn-ghost btn-sm" href={`tel:${store.phone.replace(/[^\d+]/g, '')}`}><Icon name="phone" size={16} />Ligar</a>}
          {wa && <a className="btn btn-green btn-sm" target="_blank" rel="noopener noreferrer" href={`https://wa.me/${wa.startsWith('55') ? wa : '55' + wa}?text=${encodeURIComponent(`Olá! Vi a ${store.name} no Trato Feito.`)}`}>WhatsApp</a>}
        </div>
      </section>

      <section className="section">
        <div className="section-head"><h2>Estoque da loja</h2></div>
        {vehicles.length ? <VehicleGrid items={vehicles} /> : <Empty icon="car" title="Nenhum veículo publicado" text="Esta loja ainda não tem anúncios ativos." />}
      </section>

      {ask && (
        <Modal title={`Seguir ${store.name}`} onClose={() => setAsk(false)}>
          <div className="col">
            <p className="muted small">Você receberá novidades do estoque desta loja. A loja só enxerga seus dados se você permitir.</p>
            <label className="check"><input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} />Permitir que a loja veja meu perfil (nome e contato) como seguidor</label>
            <button className="btn btn-primary btn-block" disabled={busy} onClick={() => follow(share)}>{busy ? 'Salvando…' : 'Seguir loja'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
