import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Badge, Empty, ErrorBox, Field, Modal, PageLoading, Spinner, Tabs, errMsg, useDebounced, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { ago, brl, dateTime, L, SOURCES, STAGES } from '../../lib/format';
import { useSession } from '../../lib/session';
import type { Lead, Vehicle } from '../../lib/types';
import { MoveStageModal, StageBadge, StageSelect, isManager } from './core';

interface Member { userId: string; name: string; role: string; status: string }
interface Activity { id: string; type: string; content?: string | null; data: any; actorName?: string | null; scheduledFor?: string | null; createdAt: string }
interface Detail { lead: Lead; conversationId: string | null; activities: Activity[] }

const actLabel: Record<string, string> = { created: 'Lead criado', stage_change: 'Mudança de etapa', assignment: 'Responsável alterado', message: 'Mensagem enviada', note: 'Observação', call: 'Ligação', followup: 'Retorno agendado' };
const actIcon: Record<string, any> = { created: 'plus', stage_change: 'kanban', assignment: 'user', message: 'chat', note: 'edit', call: 'phone', followup: 'calendar' };

/** Membros ativos da loja, para atribuição e filtros. */
export function useTeam() {
  const t = useFetch<{ members: Member[] }>('/stores/current/team');
  return (t.data?.members ?? []).filter((m) => m.status === 'active');
}

export default function Leads() {
  const { id } = useParams();
  const nav = useNavigate();
  const [q, setQ] = useState(''); const [stage, setStage] = useState(''); const [source, setSource] = useState(''); const [assignedTo, setAssignedTo] = useState('');
  const dq = useDebounced(q);
  const list = useFetch<{ leads: Lead[] }>('/crm/leads', { q: dq, stage, source, assignedTo });
  const [creating, setCreating] = useState(false);
  const leads = list.data?.leads ?? [];
  const team = useTeam();

  return (
    <div>
      <div className="page-head">
        <div><h1>Leads</h1><p className="muted">{list.data ? `${leads.length} lead(s)` : ' '}</p></div>
        <button className="btn btn-primary" onClick={() => setCreating(true)}><Icon name="plus" size={18} />Novo lead</button>
      </div>
      <div className={`s-core-split ${id ? 'has-detail' : ''}`}>
        <div className="s-core-list-pane">
          <div className="s-core-toolbar">
            <input className="input grow-search" type="search" placeholder="Buscar nome, e-mail, telefone…" aria-label="Buscar leads" value={q} onChange={(e) => setQ(e.target.value)} />
            <select className="select" aria-label="Filtrar por etapa" value={stage} onChange={(e) => setStage(e.target.value)}><option value="">Todas as etapas</option>{STAGES.map((s) => <option key={s} value={s}>{L.stage[s]}</option>)}</select>
            <select className="select" aria-label="Filtrar por origem" value={source} onChange={(e) => setSource(e.target.value)}><option value="">Todas as origens</option>{SOURCES.map((s) => <option key={s} value={s}>{L.source[s]}</option>)}</select>
            <select className="select" aria-label="Filtrar por responsável" value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)}><option value="">Todos os responsáveis</option><option value="none">Sem responsável</option>{team.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}</select>
            {list.loading && <Spinner />}
          </div>
          {list.error && <ErrorBox msg={list.error} retry={list.reload} />}
          {list.data && !leads.length && <div className="card"><Empty icon="users" title="Nenhum lead encontrado" text="Os leads chegam quando compradores pedem contato, favoritam ou conversam. Você também pode cadastrar um manualmente." /></div>}
          {leads.length > 0 && <div className="card flush">{leads.map((l) => (
            <Link key={l.id} to={`/lojista/leads/${l.id}`} className={`s-core-lead-row ${l.id === id ? 'active' : ''}`}>
              <Avatar name={l.name} />
              <div className="grow">
                <div className="row between"><span className="bold truncate">{l.name}</span><span className="xs faint" style={{ flex: 'none' }}>{ago(l.createdAt)}</span></div>
                <div className="small muted truncate">{l.vehicle?.title ?? 'Sem veículo'} · {L.source[l.source] ?? l.source}</div>
                <div className="row wrap" style={{ gap: 6, marginTop: 4 }}><StageBadge stage={l.stage} />{l.assigneeName ? <span className="xs faint">{l.assigneeName}</span> : <Badge tone="amber">Sem responsável</Badge>}{l.unreadMessages > 0 && <span className="dot">{l.unreadMessages}</span>}</div>
              </div>
            </Link>))}</div>}
        </div>
        {id && <LeadDetail key={id} id={id} team={team} onChanged={list.reload} onClose={() => nav('/lojista/leads')} />}
      </div>
      {creating && <NewLead onClose={() => setCreating(false)} onCreated={(lid) => { setCreating(false); list.reload(); nav(`/lojista/leads/${lid}`); }} />}
    </div>
  );
}

function NewLead({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const vehicles = useFetch<{ items: Vehicle[] }>('/inventory/vehicles', { pageSize: 100 });
  const [f, setF] = useState({ name: '', phone: '', email: '', vehicleId: '' });
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr('');
    try {
      const r = await api<Detail>('/crm/leads', { body: { name: f.name.trim(), phone: f.phone.trim() || undefined, email: f.email.trim() || undefined, vehicleId: f.vehicleId || undefined } });
      toast('Lead cadastrado', 'success'); onCreated(r.lead.id);
    } catch (x) { setErr(errMsg(x)); } finally { setBusy(false); }
  };
  return (
    <Modal title="Novo lead" onClose={onClose}>
      <form className="col" onSubmit={submit}>
        {err && <div className="alert" role="alert">{err}</div>}
        <Field label="Nome *"><input className="input" autoFocus required minLength={2} maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Telefone"><input className="input" type="tel" maxLength={30} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <Field label="E-mail"><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        <Field label="Veículo de interesse"><select className="select" value={f.vehicleId} onChange={(e) => setF({ ...f, vehicleId: e.target.value })}><option value="">Nenhum</option>{vehicles.data?.items.map((v) => <option key={v.id} value={v.id}>{v.brand} {v.model} {v.modelYear} — {brl(v.priceCents)}</option>)}</select></Field>
        <div className="row" style={{ justifyContent: 'flex-end' }}><button type="button" className="btn btn-ghost" onClick={onClose}>Cancelar</button><button className="btn btn-primary" disabled={busy || f.name.trim().length < 2}>{busy ? 'Salvando…' : 'Cadastrar'}</button></div>
      </form>
    </Modal>
  );
}

function LeadDetail({ id, team, onChanged, onClose }: { id: string; team: Member[]; onChanged: () => void; onClose: () => void }) {
  const toast = useToast();
  const { me, store } = useSession();
  const { data, loading, error, reload, setData } = useFetch<Detail>(`/crm/leads/${id}`);
  const [moving, setMoving] = useState<string | null>(null);
  const [tab, setTab] = useState<'note' | 'call' | 'followup'>('note');
  const [content, setContent] = useState(''); const [when, setWhen] = useState(''); const [busy, setBusy] = useState(false);
  const [cls, setCls] = useState<{ temperature: 'hot' | 'warm' | 'cold'; score: number; reasons: string[] } | null>(null); const [clsBusy, setClsBusy] = useState(false);
  const manager = isManager(store?.role);

  const apply = (d: Detail) => { setData(d); onChanged(); };
  const quickMove = async (stage: string) => {
    if (!data) return;
    if (stage === 'won' || stage === 'lost') { setMoving(stage); return; }
    try { apply(await api<Detail>(`/crm/leads/${id}/stage`, { body: { stage } })); toast(`Etapa: ${L.stage[stage]}`, 'success'); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const assign = async (userId: string | null) => {
    try { apply(await api<Detail>(`/crm/leads/${id}/assign`, { body: { userId } })); toast(userId ? 'Responsável atualizado' : 'Responsável removido', 'success'); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const addActivity = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true);
    try {
      apply(await api<Detail>(`/crm/leads/${id}/activities`, { body: { type: tab, content: content.trim(), scheduledFor: tab === 'followup' ? new Date(when).toISOString() : undefined } }));
      setContent(''); setWhen(''); toast(tab === 'followup' ? 'Retorno agendado' : 'Registrado', 'success');
    } catch (x) { toast(errMsg(x), 'error'); } finally { setBusy(false); }
  };
  const classify = async () => {
    setClsBusy(true);
    try { const r = await api<{ classification: NonNullable<typeof cls> }>(`/crm/leads/${id}/ai/classification`); setCls(r.classification); } catch (e) { toast(errMsg(e), 'error'); } finally { setClsBusy(false); }
  };

  if (loading && !data) return <div className="card"><PageLoading /></div>;
  if (error || !data) return <div className="card col"><ErrorBox msg={error ?? 'Lead não encontrado'} retry={reload} /><button className="btn btn-ghost" onClick={onClose}>Voltar à lista</button></div>;
  const { lead, activities, conversationId } = data;
  const closed = lead.stage === 'won' || lead.stage === 'lost';
  const nameOf = (uid?: string | null) => (uid ? team.find((m) => m.userId === uid)?.name ?? 'outro membro' : 'ninguém');
  const wa = lead.phone ? `https://wa.me/${lead.phone.replace(/\D/g, '').replace(/^(?!55)/, '55')}` : null;

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="card col">
        <div className="row"><button className="btn btn-ghost btn-icon btn-sm s-core-back" aria-label="Voltar à lista" onClick={onClose}><Icon name="left" size={18} /></button>
          <Avatar name={lead.name} size="lg" /><div className="grow"><h2 className="truncate">{lead.name}</h2><div className="row wrap" style={{ gap: 6 }}><StageBadge stage={lead.stage} /><Badge>{L.source[lead.source] ?? lead.source}</Badge></div></div></div>
        <div className="col small" style={{ gap: 6 }}>
          {lead.phone && <div className="row"><Icon name="phone" size={16} /><a href={`tel:${lead.phone}`}>{lead.phone}</a>{wa && <a href={wa} target="_blank" rel="noreferrer" className="btn btn-ghost btn-sm">WhatsApp</a>}</div>}
          {lead.email && <div className="row"><Icon name="mail" size={16} /><a href={`mailto:${lead.email}`} className="truncate">{lead.email}</a></div>}
          <div className="row"><Icon name="clock" size={16} />Entrou em {dateTime(lead.createdAt)}{lead.nextFollowupAt && <Badge tone="amber">Retorno {dateTime(lead.nextFollowupAt)}</Badge>}</div>
          {lead.lostReason && <div className="alert"><b>Motivo da perda:</b> {lead.lostReason}</div>}
        </div>
        {lead.vehicle && <div className="row" style={{ padding: 10, background: 'var(--navy-50)', borderRadius: 12 }}>
          <div className="thumb">{lead.vehicle.coverUrl ? <img src={lead.vehicle.coverUrl} alt="" /> : <Icon name="car" size={24} />}</div>
          <div className="grow"><div className="bold truncate">{lead.vehicle.title}</div><div className="small muted">{brl(lead.vehicle.priceCents)} · {L.vehicleStatus[lead.vehicle.status] ?? lead.vehicle.status}</div></div>
          <Link to={`/lojista/estoque/${lead.vehicle.id}`} className="btn btn-ghost btn-sm">Abrir</Link></div>}
        <div className="s-core-chat-actions">
          {!closed && <StageSelect value={lead.stage} onChange={quickMove} label="Mover para…" />}
          {closed && <StageSelect value={lead.stage} onChange={quickMove} label="Reabrir / mover…" />}
          {conversationId && <Link to={`/lojista/conversas/${conversationId}`} className="btn btn-primary btn-sm"><Icon name="chat" size={16} />Abrir conversa{lead.unreadMessages > 0 ? ` (${lead.unreadMessages})` : ''}</Link>}
        </div>
      </div>

      <div className="card col">
        <div className="card-title"><h3>Responsável</h3></div>
        <div className="row wrap"><Icon name="user" size={16} /><span>{lead.assigneeName ?? 'Sem responsável'}</span></div>
        {manager ? (
          <select className="select" aria-label="Atribuir vendedor" value={lead.assignedTo ?? ''} onChange={(e) => assign(e.target.value || null)}>
            <option value="">Sem responsável</option>{team.map((m) => <option key={m.userId} value={m.userId}>{m.name} — {L.role[m.role]}</option>)}
          </select>
        ) : lead.assignedTo !== me?.user.id ? <button className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => assign(me!.user.id)}>Assumir este lead</button> : null}
      </div>

      <div className="card col">
        <div className="card-title"><h3>Classificação por IA</h3><span className="s-core-ai-chip">Sugestão</span></div>
        {cls ? <div className="col" style={{ gap: 6 }}>
          <div className="row"><Badge tone={cls.temperature === 'hot' ? 'red' : cls.temperature === 'warm' ? 'amber' : 'gray'}>{L.temp[cls.temperature]}</Badge><b>{cls.score}/100</b></div>
          <ul className="small muted" style={{ margin: 0, paddingLeft: 18 }}>{cls.reasons.map((r) => <li key={r}>{r}</li>)}</ul></div>
          : <p className="small muted">Estima o quanto o lead está quente, com base em dados reais (etapa, origem, mensagens). Não altera o lead.</p>}
        <button className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start' }} onClick={classify} disabled={clsBusy}><Icon name="zap" size={16} />{clsBusy ? 'Analisando…' : cls ? 'Reclassificar' : 'Classificar lead'}</button>
      </div>

      <div className="card col">
        <div className="card-title"><h3>Registrar atividade</h3></div>
        <Tabs value={tab} onChange={setTab} items={[{ id: 'note', label: 'Observação' }, { id: 'call', label: 'Ligação' }, { id: 'followup', label: 'Agendar retorno' }]} />
        <form className="col" onSubmit={addActivity}>
          <textarea className="textarea" required maxLength={2000} aria-label="Conteúdo" placeholder={tab === 'note' ? 'Escreva uma observação…' : tab === 'call' ? 'Resumo da ligação…' : 'O que retomar?'} value={content} onChange={(e) => setContent(e.target.value)} />
          {tab === 'followup' && <Field label="Data e hora do retorno"><input className="input" type="datetime-local" required value={when} onChange={(e) => setWhen(e.target.value)} /></Field>}
          <button className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={busy || !content.trim() || (tab === 'followup' && !when)}>{busy ? 'Salvando…' : tab === 'followup' ? 'Agendar' : 'Registrar'}</button>
        </form>
      </div>

      <div className="card col">
        <div className="card-title"><h3>Histórico</h3></div>
        {!activities.length ? <p className="muted small">Sem atividades.</p> : (
          <ul className="s-core-timeline">{activities.map((a) => (
            <li key={a.id}>
              <div className="row small"><Icon name={actIcon[a.type] ?? 'info'} size={14} /><b>{actLabel[a.type] ?? a.type}</b></div>
              {a.type === 'stage_change' && <div className="small">{L.stage[a.data?.from] ?? a.data?.from} → {L.stage[a.data?.to] ?? a.data?.to}{a.content ? ` — ${a.content}` : ''}</div>}
              {a.type === 'assignment' && <div className="small">{nameOf(a.data?.from)} → {nameOf(a.data?.to)}</div>}
              {!['stage_change', 'assignment'].includes(a.type) && a.content && <div className="small" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{a.content}</div>}
              {a.type === 'followup' && a.scheduledFor && <div className="xs">Para {dateTime(a.scheduledFor)}</div>}
              <div className="xs faint">{dateTime(a.createdAt)}{a.actorName ? ` · ${a.actorName}` : ''}</div>
            </li>))}</ul>
        )}
      </div>

      {moving && <MoveStageModal leadId={id} name={lead.name} stage={moving} hasVehicle={!!lead.vehicle} onClose={() => setMoving(null)} onDone={(d) => { setMoving(null); apply(d); }} />}
    </div>
  );
}
