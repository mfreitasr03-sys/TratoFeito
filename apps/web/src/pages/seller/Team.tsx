import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Badge, Empty, ErrorBox, Field, Modal, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L, minutes, dateShort } from '../../lib/format';
import { useSession } from '../../lib/session';

interface Member { id: string; userId: string; name: string; email: string; phone?: string | null; role: 'owner' | 'manager' | 'seller'; status: string; leadsAssigned: number; sales: number }
interface Perf { userId: string; conversionRate: number; avgResponseMinutes: number | null; active: number }

export default function Team() {
  const { me, store, reload, setStoreId } = useSession();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const role = store?.role ?? 'seller';
  const isOwner = role === 'owner', canInvite = role !== 'seller';
  const team = useFetch<{ members: Member[]; invitations: { id: string; email: string; role: string; expiresAt: string }[] }>('/stores/current/team');
  const perf = useFetch<{ bySeller: Perf[] }>(canInvite ? '/crm/indicators' : null);
  const [invite, setInvite] = useState({ email: '', role: 'seller' as 'seller' | 'manager' });
  const [issued, setIssued] = useState<{ token: string; expiresAt: string; email: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<Member | null>(null);
  const [token, setToken] = useState(sp.get('convite') ?? '');
  useEffect(() => { const t = sp.get('convite'); if (t) setToken(t); }, [sp]);

  const send = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      const r = await api<{ token: string; expiresAt: string }>('/stores/current/team/invitations', { body: invite });
      setIssued({ ...r, email: invite.email }); setInvite({ ...invite, email: '' }); team.reload(); toast('Convite criado', 'success');
    } catch (err) { toast(errMsg(err), 'error'); } finally { setBusy(false); }
  };
  const accept = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      const r = await api<{ store: { id: string; name: string } }>('/invitations/accept', { body: { token: token.trim() } });
      await reload(); setStoreId(r.store.id); setSp({}); setToken(''); toast(`Você agora faz parte de ${r.store.name}`, 'success');
    } catch (err) { toast(errMsg(err), 'error'); } finally { setBusy(false); }
  };
  const link = issued ? `${location.origin}/lojista/equipe?convite=${issued.token}` : '';
  const copy = async (v: string) => { try { await navigator.clipboard.writeText(v); toast('Copiado', 'success'); } catch { toast('Copie manualmente o texto', 'error'); } };
  const perfOf = (id: string) => perf.data?.bySeller?.find((p) => p.userId === id);

  if (team.loading) return <PageLoading />;
  return (
    <div className="col" style={{ gap: 20 }}>
      <div className="page-head"><h1>Equipe</h1>{store && <Badge>{L.role[role]}</Badge>}</div>
      {team.error && <ErrorBox msg={team.error} retry={team.reload} />}

      <section className="card flush" aria-label="Membros da equipe">
        <div style={{ padding: 16 }} className="card-title"><h2>Membros</h2><span className="muted small">{team.data?.members.filter((m) => m.status === 'active').length ?? 0} ativos</span></div>
        {team.data?.members.map((m) => {
          const p = perfOf(m.userId);
          return (
            <div key={m.id} className="list-item s-mgmt-member" style={{ padding: '12px 16px', opacity: m.status === 'active' ? 1 : .6 }}>
              <Avatar name={m.name} />
              <div className="grow">
                <div className="row wrap" style={{ gap: 6 }}><b className="truncate">{m.name}</b><Badge tone={m.role === 'owner' ? 'solid' : ''}>{L.role[m.role]}</Badge>{m.status !== 'active' && <Badge tone="gray">Inativo</Badge>}{m.userId === me?.user.id && <Badge tone="green">Você</Badge>}</div>
                <div className="small muted truncate">{m.email}</div>
                <div className="small muted s-mgmt-stats">
                  <span>{m.leadsAssigned} leads</span><span>{m.sales} vendas</span>
                  {p && <><span>Conversão {p.conversionRate}%</span><span>Resposta {minutes(p.avgResponseMinutes)}</span></>}
                </div>
              </div>
              {isOwner && <button className="btn btn-sm" onClick={() => setEdit(m)} aria-label={`Gerenciar ${m.name}`}><Icon name="edit" size={16} /><span className="hide-mobile">Gerenciar</span></button>}
            </div>
          );
        })}
        {!team.data?.members.length && <Empty icon="users" title="Sem membros" />}
      </section>

      <div className="grid-2">
        {canInvite && (
          <section className="card" aria-label="Convidar usuário">
            <div className="card-title"><h2>Convidar usuário</h2></div>
            <form className="col" onSubmit={send}>
              <Field label="E-mail do convidado" hint="O convite vale por 7 dias. O e-mail precisa ser o da conta de quem aceitar."><input className="input" type="email" required value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} /></Field>
              <Field label="Papel"><select className="select" value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value as 'seller' | 'manager' })}>
                <option value="seller">Vendedor</option>{isOwner && <option value="manager">Gerente</option>}</select></Field>
              <button className="btn btn-primary" disabled={busy || !invite.email}>{busy ? 'Criando…' : 'Criar convite'}</button>
            </form>
            {issued && (
              <div className="alert info" style={{ marginTop: 14 }} role="status">
                <b>Convite criado para {issued.email}</b>
                <p className="small" style={{ margin: '4px 0 8px' }}>O envio por e-mail ainda não está configurado: compartilhe este link com a pessoa. Ele aparece só agora e vale até {dateShort(issued.expiresAt)}.</p>
                <input className="input" readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Link do convite" />
                <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={() => copy(link)}><Icon name="share" size={16} />Copiar link</button>
              </div>
            )}
            {!!team.data?.invitations.length && (
              <div style={{ marginTop: 14 }}>
                <div className="label">Convites pendentes</div>
                {team.data.invitations.map((i) => <div key={i.id} className="list-item"><Icon name="mail" size={18} /><span className="grow truncate">{i.email}</span><Badge tone="gray">{L.role[i.role]}</Badge><span className="xs muted">até {dateShort(i.expiresAt)}</span></div>)}
              </div>
            )}
          </section>
        )}
        <section className="card" aria-label="Tenho um convite">
          <div className="card-title"><h2>Tenho um convite</h2></div>
          <p className="muted small" style={{ marginBottom: 10 }}>Cole o código (ou abra o link recebido) para entrar na equipe de outra loja com esta mesma conta ({me?.user.email}).</p>
          <form className="col" onSubmit={accept}>
            <Field label="Código do convite"><input className="input" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" /></Field>
            <button className="btn btn-primary" disabled={busy || token.trim().length < 10}>Aceitar convite</button>
          </form>
        </section>
      </div>
      {edit && <MemberModal m={edit} self={edit.userId === me?.user.id} onClose={() => setEdit(null)} onDone={() => { setEdit(null); team.reload(); }} />}
    </div>
  );
}

function MemberModal({ m, self, onClose, onDone }: { m: Member; self: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [role, setRole] = useState(m.role);
  const [busy, setBusy] = useState(false);
  const save = async (body: { role?: string; status?: string }, msg: string) => {
    setBusy(true);
    try { await api(`/stores/current/team/${m.id}`, { method: 'PATCH', body }); toast(msg, 'success'); onDone(); }
    catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  return (
    <Modal title={m.name} onClose={onClose}>
      <div className="col">
        <p className="muted small">{m.email}{self && ' · você'}</p>
        <Field label="Papel"><select className="select" value={role} onChange={(e) => setRole(e.target.value as Member['role'])}>
          <option value="owner">Proprietário</option><option value="manager">Gerente</option><option value="seller">Vendedor</option></select></Field>
        <button className="btn btn-primary" disabled={busy || role === m.role} onClick={() => save({ role }, 'Papel atualizado')}>Salvar papel</button>
        <div className="divider" />
        {m.status === 'active'
          ? <><button className="btn btn-red" disabled={busy} onClick={() => save({ status: 'inactive' }, 'Membro desativado')}>Desativar acesso</button>
            <p className="hint">Os leads em aberto deste membro voltam para a fila sem responsável.</p></>
          : <button className="btn btn-green" disabled={busy} onClick={() => save({ status: 'active' }, 'Membro reativado')}>Reativar acesso</button>}
      </div>
    </Modal>
  );
}
