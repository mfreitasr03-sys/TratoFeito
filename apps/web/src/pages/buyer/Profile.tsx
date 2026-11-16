import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Empty, ErrorBox, Field, Modal, PageLoading, Tabs, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { brl, ago, centsToReais, L, reaisToCents } from '../../lib/format';
import { useSession } from '../../lib/session';

type Tab = 'data' | 'prefs' | 'history' | 'contacts' | 'stores' | 'privacy';
interface Ev { id: string; type: string; createdAt: string; data: any; vehicle: { id: string; title: string; priceCents: number; coverUrl?: string | null } | null; storeName?: string | null }

function EventList({ type }: { type?: string }) {
  const { data, loading, error, reload } = useFetch<{ events: Ev[] }>('/me/history', type ? { type } : undefined);
  if (loading && !data) return <PageLoading />;
  if (error || !data) return <ErrorBox msg={error ?? 'Falha ao carregar'} retry={reload} />;
  if (!data.events.length) return <Empty icon="history" title={type === 'contact' ? 'Nenhuma solicitação de contato' : 'Sem histórico ainda'} text="Suas interações aparecerão aqui." />;
  return (
    <div className="card" style={{ padding: '4px 14px' }}>
      {data.events.map((e) => {
        const inner = (<>
          <div className="thumb" style={{ width: 56, height: 42, borderRadius: 8, overflow: 'hidden', background: 'var(--navy-50)', flex: 'none' }}>
            {e.vehicle?.coverUrl && <img src={e.vehicle.coverUrl} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
          </div>
          <div className="grow" style={{ minWidth: 0 }}>
            <div className="small bold">{L.event[e.type] ?? e.type}{e.type === 'search' && e.data?.q ? `: “${e.data.q}”` : ''}</div>
            <div className="xs muted truncate">{e.vehicle ? `${e.vehicle.title} · ${brl(e.vehicle.priceCents)}` : e.storeName ?? ''}{e.vehicle && e.storeName ? ` · ${e.storeName}` : ''}</div>
          </div>
          <span className="xs muted">{ago(e.createdAt)}</span>
        </>);
        return e.vehicle ? <Link key={e.id} to={`/veiculo/${e.vehicle.id}`} className="hist-item">{inner}</Link> : <div key={e.id} className="hist-item">{inner}</div>;
      })}
    </div>
  );
}

function Following() {
  const { data, loading, error, reload } = useFetch<{ stores: { id: string; name: string; slug: string; city?: string; state?: string; logoUrl?: string | null; shareProfile: boolean; vehiclesCount: number }[] }>('/me/following');
  const toast = useToast();
  if (loading && !data) return <PageLoading />;
  if (error || !data) return <ErrorBox msg={error ?? 'Falha ao carregar'} retry={reload} />;
  if (!data.stores.length) return <Empty icon="store" title="Você ainda não segue lojas" text="Siga lojas para acompanhar novidades do estoque." action={<Link to="/explorar" className="btn btn-primary">Explorar</Link>} />;
  const unfollow = async (id: string) => { try { await api(`/me/following/${id}`, { method: 'DELETE' }); toast('Deixou de seguir', 'success'); reload(); } catch (e) { toast(errMsg(e), 'error'); } };
  return (
    <div className="card" style={{ padding: '4px 14px' }}>
      {data.stores.map((s) => (
        <div key={s.id} className="list-item">
          <Link to={`/loja/${s.slug}`} className="row grow" style={{ minWidth: 0, color: 'inherit', textDecoration: 'none' }}>
            <Avatar name={s.name} src={s.logoUrl} />
            <div style={{ minWidth: 0 }}><div className="bold truncate">{s.name}</div><div className="xs muted">{s.vehiclesCount} veículos · {s.shareProfile ? 'perfil visível à loja' : 'perfil privado'}</div></div>
          </Link>
          <button className="btn btn-ghost btn-sm" onClick={() => unfollow(s.id)}>Deixar de seguir</button>
        </div>
      ))}
    </div>
  );
}

export default function Profile() {
  const { me, reload, logout, setStoreId } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('data');
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState(false);
  const file = useRef<HTMLInputElement>(null);

  const [f, setF] = useState({ name: '', phone: '', city: '', state: '' });
  const [cats, setCats] = useState<string[]>([]);
  const [brands, setBrands] = useState('');
  const [pMin, setPMin] = useState('');
  const [pMax, setPMax] = useState('');
  useEffect(() => {
    if (!me) return;
    setF({ name: me.user.name, phone: me.user.phone ?? '', city: me.user.city ?? '', state: me.user.state ?? '' });
    setCats(me.buyerProfile.preferredCategories); setBrands(me.buyerProfile.preferredBrands.join(', '));
    setPMin(centsToReais(me.buyerProfile.priceMinCents)); setPMax(centsToReais(me.buyerProfile.priceMaxCents));
  }, [me]);
  if (!me) return <PageLoading />;

  const patch = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await api('/me', { method: 'PATCH', body }); await reload(); toast(ok, 'success'); } catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  const saveData = () => patch({ name: f.name, phone: f.phone || null, city: f.city || null, state: f.state ? f.state.toUpperCase() : null }, 'Perfil atualizado');
  const savePrefs = () => {
    const min = pMin.trim() ? reaisToCents(pMin) : null, max = pMax.trim() ? reaisToCents(pMax) : null;
    if ((min !== null && Number.isNaN(min)) || (max !== null && Number.isNaN(max))) { toast('Informe valores válidos', 'error'); return; }
    if (min !== null && max !== null && min > max) { toast('O preço mínimo não pode ser maior que o máximo', 'error'); return; }
    patch({ preferredCategories: cats, preferredBrands: brands.split(',').map((b) => b.trim()).filter(Boolean), priceMinCents: min, priceMaxCents: max }, 'Preferências salvas');
  };
  const avatar = async (fl?: File | null) => {
    if (!fl) return;
    const form = new FormData(); form.append('avatar', fl);
    try { await api('/me/avatar', { method: 'POST', form }); await reload(); toast('Foto atualizada', 'success'); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const exportData = async () => {
    try {
      const d = await api('/me/export');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' }));
      a.download = 'meus-dados-trato-feito.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    } catch (e) { toast(errMsg(e), 'error'); }
  };
  const resend = async () => {
    setBusy(true);
    try {
      const r = await api<{ result: string }>('/auth/resend-verification', { method: 'POST' });
      toast(r.result === 'already_verified' ? 'Seu e-mail já está confirmado' : 'Link enviado. Verifique sua caixa de entrada.', 'success');
      if (r.result === 'already_verified') await reload();
    } catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { await api('/me', { method: 'DELETE' }); await logout(); toast('Conta excluída', 'success'); nav('/'); }
    catch (e) { toast(errMsg(e), 'error'); setBusy(false); }
  };

  return (
    <div className="col">
      {me.user.emailVerified === false && (
        <div className="alert info" role="note">
          <b>Confirme seu e-mail.</b> Enviamos um link para {me.user.email}.{' '}
          <button className="link-btn" disabled={busy} onClick={resend}>Reenviar link</button>
        </div>)}
      <section className="card profile-head">
        <Avatar name={me.user.name} src={me.user.avatarUrl} size="lg" />
        <div className="grow" style={{ minWidth: 0 }}>
          <h1 className="truncate">{me.user.name}</h1><div className="muted small truncate">{me.user.email}</div>
          <input ref={file} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { avatar(e.target.files?.[0]); e.target.value = ''; }} />
          <button className="link-btn small" onClick={() => file.current?.click()}>Alterar foto</button>
        </div>
      </section>

      <section className="card col">
        <h3>Ambientes</h3>
        <div className="row wrap">
          {me.environments.seller
            ? me.stores.map((s) => <button key={s.id} className="btn btn-sm" onClick={() => { setStoreId(s.id); nav('/lojista'); }}><Icon name="store" size={16} />Lojista · {s.name}</button>)
            : <Link to="/lojista/nova-loja" className="btn btn-sm"><Icon name="plus" size={16} />Cadastrar minha loja</Link>}
          {me.environments.admin && <Link to="/admin" className="btn btn-sm"><Icon name="shield" size={16} />Administração</Link>}
        </div>
        <p className="xs muted">Você troca de ambiente com a mesma conta, sem novo login.</p>
      </section>

      <div style={{ overflowX: 'auto' }}>
        <Tabs value={tab} onChange={setTab} items={[
          { id: 'data', label: 'Dados' }, { id: 'prefs', label: 'Preferências' }, { id: 'history', label: 'Histórico' },
          { id: 'contacts', label: 'Contatos' }, { id: 'stores', label: 'Lojas' }, { id: 'privacy', label: 'Privacidade' }]} />
      </div>

      {tab === 'data' && (
        <form className="card col" onSubmit={(e) => { e.preventDefault(); saveData(); }}>
          <Field label="Nome"><input className="input" required minLength={2} maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
          <Field label="E-mail" hint="O e-mail não pode ser alterado aqui."><input className="input" value={me.user.email} disabled /></Field>
          <Field label="Telefone"><input className="input" type="tel" inputMode="tel" autoComplete="tel" maxLength={30} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
          <div className="form-grid two">
            <Field label="Cidade"><input className="input" maxLength={80} value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} /></Field>
            <Field label="UF"><input className="input" maxLength={2} value={f.state} onChange={(e) => setF({ ...f, state: e.target.value.toUpperCase() })} /></Field>
          </div>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Salvando…' : 'Salvar dados'}</button>
        </form>
      )}

      {tab === 'prefs' && (
        <form className="card col" onSubmit={(e) => { e.preventDefault(); savePrefs(); }}>
          <div className="filter-group"><span className="label">Categorias de interesse</span>
            <div className="row wrap">{(['car', 'motorcycle'] as const).map((c) => (
              <button type="button" key={c} className={`chip ${cats.includes(c) ? 'on' : ''}`} aria-pressed={cats.includes(c)} onClick={() => setCats(cats.includes(c) ? cats.filter((x) => x !== c) : [...cats, c])}>{L.category[c]}s</button>))}</div>
          </div>
          <Field label="Marcas preferidas" hint="Separe por vírgula. Ex.: Toyota, Honda"><input className="input" value={brands} onChange={(e) => setBrands(e.target.value)} /></Field>
          <div className="form-grid two">
            <Field label="Preço mínimo (R$)"><input className="input" inputMode="decimal" value={pMin} onChange={(e) => setPMin(e.target.value)} /></Field>
            <Field label="Preço máximo (R$)"><input className="input" inputMode="decimal" value={pMax} onChange={(e) => setPMax(e.target.value)} /></Field>
          </div>
          <p className="xs muted">Essas preferências personalizam o seu feed.</p>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Salvando…' : 'Salvar preferências'}</button>
        </form>
      )}

      {tab === 'history' && <EventList />}
      {tab === 'contacts' && <EventList type="contact" />}
      {tab === 'stores' && <Following />}

      {tab === 'privacy' && (
        <section className="card col">
          <h3>Seus dados (LGPD)</h3>
          <p className="small muted">Você pode baixar uma cópia de tudo que guardamos sobre você ou excluir sua conta. Leads e vendas já registrados são anonimizados para preservar o histórico das lojas.</p>
          <div className="row wrap">
            <button className="btn" onClick={exportData}><Icon name="dl" size={18} />Exportar meus dados</button>
            <button className="btn btn-red" onClick={() => setDel(true)}><Icon name="trash" size={18} />Excluir conta</button>
          </div>
        </section>
      )}
      <button className="btn btn-ghost" onClick={async () => { await logout(); nav('/'); }}><Icon name="logout" size={18} />Sair</button>

      {del && (
        <Modal title="Excluir conta" onClose={() => setDel(false)}>
          <div className="col">
            <div className="alert">Esta ação é permanente: sua conta será anonimizada e você será desconectado.</div>
            <button className="btn btn-red btn-block" disabled={busy} onClick={remove}>{busy ? 'Excluindo…' : 'Sim, excluir minha conta'}</button>
            <button className="btn btn-ghost btn-block" onClick={() => setDel(false)}>Cancelar</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
