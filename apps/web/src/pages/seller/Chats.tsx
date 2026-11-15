import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Badge, Empty, ErrorBox, PageLoading, Spinner, errMsg, useFetch, useRealtime, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { ago, brl, dateTime, L } from '../../lib/format';
import { useSession } from '../../lib/session';
import type { Conversation, Message } from '../../lib/types';
import { useTeam } from './Leads';
import { StageBadge, isManager } from './core';

interface Analysis { summary: string; intent: 'high' | 'medium' | 'low' | 'unknown'; objections: string[]; nextSteps: string[] }
interface Assist { analysis: Analysis; suggestions: string[]; provider: string; autoSend: false }

/**
 * Painel de IA assistiva. A IA apenas SUGERE: o texto vai para o campo de mensagem e só é enviado
 * quando a pessoa clica em "Enviar" (a API também devolve autoSend:false por contrato).
 */
function AiPanel({ id, onUse }: { id: string; onUse: (text: string) => void }) {
  const toast = useToast();
  const [data, setData] = useState<Assist | null>(null); const [busy, setBusy] = useState(false);
  useEffect(() => { setData(null); }, [id]);
  const run = async () => {
    setBusy(true);
    try { setData(await api<Assist>(`/crm/conversations/${id}/ai`)); } catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  return (
    <div className="ai-box">
      <div className="row between"><div className="row"><Icon name="zap" size={16} /><b className="small">Assistente de IA</b><span className="s-core-ai-chip">Sugestões</span></div>
        <button className="btn btn-ghost btn-sm" onClick={run} disabled={busy}>{busy ? 'Analisando…' : data ? 'Atualizar' : 'Analisar conversa'}</button></div>
      {!data && <p className="xs muted" style={{ marginTop: 6 }}>Resume a conversa, identifica intenção e objeções e sugere respostas com base apenas nos dados reais. Nada é enviado sem você.</p>}
      {data && (
        <div className="col" style={{ gap: 8, marginTop: 8 }}>
          <div className="small">{data.analysis.summary}</div>
          <div className="row wrap" style={{ gap: 6 }}><span className="xs muted">Intenção de compra:</span><Badge tone={data.analysis.intent === 'high' ? 'green' : data.analysis.intent === 'medium' ? 'amber' : 'gray'}>{L.intent[data.analysis.intent]}</Badge></div>
          {data.analysis.objections.length > 0 && <div><div className="xs bold">Objeções identificadas</div><ul className="small muted" style={{ margin: '2px 0 0', paddingLeft: 18 }}>{data.analysis.objections.map((o) => <li key={o}>{o}</li>)}</ul></div>}
          {data.analysis.nextSteps.length > 0 && <div><div className="xs bold">Próximos passos</div><ul className="small muted" style={{ margin: '2px 0 0', paddingLeft: 18 }}>{data.analysis.nextSteps.map((o) => <li key={o}>{o}</li>)}</ul></div>}
          {data.suggestions.length > 0 && <div><div className="xs bold">Respostas sugeridas (toque para editar antes de enviar)</div>
            {data.suggestions.map((s) => <button key={s} type="button" className="suggest" onClick={() => onUse(s)}>{s}</button>)}</div>}
        </div>
      )}
    </div>
  );
}

function Thread({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { me, store, refreshSummary } = useSession();
  const myId = me?.user.id;
  const nav = useNavigate();
  const toast = useToast();
  const team = useTeam();
  const [conv, setConv] = useState<Conversation | null>(null);
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState(''); const [sending, setSending] = useState(false);
  const [showAi, setShowAi] = useState(false);
  const end = useRef<HTMLDivElement>(null); const input = useRef<HTMLTextAreaElement>(null);
  const manager = isManager(store?.role);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const d = await api<{ conversation: Conversation; messages: Message[] }>(`/crm/conversations/${id}`);
      setConv(d.conversation); setMsgs(d.messages); setErr(null); refreshSummary(); onChanged();
    } catch (e) { setErr(errMsg(e)); } finally { setLoading(false); }
  }, [id]); // eslint-disable-line
  useEffect(() => { setConv(null); setMsgs([]); setText(''); setShowAi(false); load(); }, [load]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs.length]);
  useRealtime((_ev, data) => { if (data?.conversationId === id) load(true); });

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const r = await api<{ message: Message }>(`/crm/conversations/${id}/messages`, { body: { body } });
      setMsgs((m) => (m.some((x) => x.id === r.message.id) ? m : [...m, r.message]));
      setText(''); onChanged();
    } catch (e) { toast(errMsg(e), 'error'); } finally { setSending(false); }
  };
  const act = async (path: string, body: unknown, ok: string) => {
    try { await api(`/crm/conversations/${id}/${path}`, { body }); toast(ok, 'success'); await load(true); } catch (e) { toast(errMsg(e), 'error'); }
  };

  if (loading && !conv) return <div className="thread"><PageLoading /></div>;
  if (err || !conv) return <div className="thread" style={{ padding: 16 }}><ErrorBox msg={err ?? 'Conversa não encontrada'} retry={() => load()} /></div>;
  const v = conv.vehicle; const closed = conv.status === 'closed';
  const mine = !!conv.assignedTo && conv.assignedTo === myId;
  return (
    <div className="thread">
      <div className="thread-head" style={{ flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-icon btn-sm back-btn" aria-label="Voltar às conversas" onClick={() => nav('/lojista/conversas')}><Icon name="left" size={20} /></button>
        <Avatar name={conv.buyer.name} src={conv.buyer.avatarUrl} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="bold truncate">{conv.buyer.name}</div>
          {v && <div className="xs muted truncate">{v.title} · {brl(v.priceCents)}</div>}
        </div>
        {conv.leadStage && <StageBadge stage={conv.leadStage} />}
        {closed && <Badge tone="gray">Encerrada</Badge>}
      </div>
      <div className="s-core-chat-actions" style={{ padding: '8px 14px', borderBottom: '1px solid var(--line)' }}>
        {conv.leadId && <Link to={`/lojista/leads/${conv.leadId}`} className="btn btn-ghost btn-sm"><Icon name="users" size={16} />Ver lead</Link>}
        {manager ? (
          <select className="select" style={{ width: 'auto', minHeight: 40 }} aria-label="Responsável pelo atendimento" value={conv.assignedTo ?? ''} onChange={(e) => act('assign', { userId: e.target.value || null }, 'Responsável atualizado')}>
            <option value="">Sem responsável</option>{team.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
          </select>
        ) : !mine && <button className="btn btn-ghost btn-sm" onClick={() => act('assign', { userId: myId }, 'Você assumiu o atendimento')}>Assumir atendimento</button>}
        {conv.assigneeName && <span className="xs muted"><Icon name="user" size={12} /> {conv.assigneeName}</span>}
        <button className="btn btn-ghost btn-sm" onClick={() => setShowAi((s) => !s)} aria-expanded={showAi}><Icon name="zap" size={16} />IA</button>
        <button className="btn btn-ghost btn-sm" onClick={() => act('status', { status: closed ? 'open' : 'closed' }, closed ? 'Conversa reaberta' : 'Conversa encerrada')}>{closed ? 'Reabrir' : 'Encerrar'}</button>
      </div>
      {showAi && <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--line)' }}><AiPanel id={id} onUse={(s) => { setText(s); input.current?.focus(); }} /></div>}
      <div className="msgs" aria-live="polite">
        {!msgs.length && <div className="small muted" style={{ textAlign: 'center' }}>Sem mensagens ainda.</div>}
        {msgs.map((m) => (
          <div key={m.id} className={`bubble ${m.side === 'store' ? 'me' : ''}`}>
            <div className="xs bold">{m.side === 'store' ? m.senderName : conv.buyer.name}</div>
            {m.body}<time dateTime={m.createdAt}>{dateTime(m.createdAt)}{m.side === 'store' && m.readAt ? ' · lida' : ''}</time>
          </div>
        ))}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <textarea ref={input} className="textarea" rows={1} maxLength={2000} placeholder={closed ? 'Conversa encerrada — envie para reabrir' : 'Escreva uma mensagem'} aria-label="Mensagem" value={text}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <button className="btn btn-primary btn-icon" type="submit" disabled={!text.trim() || sending} aria-label="Enviar">{sending ? <Spinner /> : <Icon name="send" size={20} />}</button>
      </form>
    </div>
  );
}

export default function SellerChats() {
  const { id } = useParams();
  const [status, setStatus] = useState<'open' | 'closed' | 'all'>('open');
  const [onlyUnread, setOnlyUnread] = useState(false);
  const list = useFetch<{ conversations: Conversation[] }>('/crm/conversations');
  useRealtime(() => list.reload());
  const all = list.data?.conversations ?? [];
  const convs = all.filter((c) => (status === 'all' || c.status === status) && (!onlyUnread || c.unread > 0));
  const unread = all.reduce((n, c) => n + c.unread, 0);

  return (
    <div>
      <div className="page-head"><div><h1>Conversas</h1><p className="muted">{list.data ? `${all.filter((c) => c.status === 'open').length} aberta(s) · ${unread} mensagem(ns) não lida(s)` : ' '}</p></div></div>
      <div className={`chat-layout ${id ? 'has-thread' : ''}`}>
        <div className="conv-col card" style={{ padding: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <div className="s-core-toolbar" style={{ padding: 10, margin: 0, borderBottom: '1px solid var(--line)' }}>
            <select className="select" aria-label="Filtrar por status" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}><option value="open">Abertas</option><option value="closed">Encerradas</option><option value="all">Todas</option></select>
            <label className="check"><input type="checkbox" checked={onlyUnread} onChange={(e) => setOnlyUnread(e.target.checked)} /><span>Não lidas</span></label>
          </div>
          {list.loading && !list.data ? <PageLoading /> : list.error ? <div style={{ padding: 12 }}><ErrorBox msg={list.error} retry={list.reload} /></div>
            : !convs.length ? <Empty icon="chat" title="Nenhuma conversa" text="Quando um comprador solicitar contato ou enviar mensagem, a conversa aparece aqui." />
            : (
              <div className="conv-list">
                {convs.map((c) => (
                  <Link key={c.id} to={`/lojista/conversas/${c.id}`} className={`conv ${c.id === id ? 'active' : ''}`}>
                    <Avatar name={c.buyer.name} src={c.buyer.avatarUrl} />
                    <div className="conv-body">
                      <div className="row between"><span className="bold truncate">{c.buyer.name}</span><span className="xs muted">{ago(c.lastMessageAt)}</span></div>
                      {c.vehicle && <div className="xs muted truncate">{c.vehicle.title}</div>}
                      <div className="small truncate" style={{ fontWeight: c.unread ? 700 : 400 }}>{c.lastBody ?? 'Sem mensagens'}</div>
                      <div className="row wrap" style={{ gap: 6, marginTop: 2 }}>{c.leadStage && <StageBadge stage={c.leadStage} />}{!c.assigneeName && <Badge tone="amber">Sem responsável</Badge>}{c.status === 'closed' && <Badge tone="gray">Encerrada</Badge>}</div>
                    </div>
                    {c.unread > 0 && <span className="dot" style={{ position: 'static' }} aria-label={`${c.unread} não lidas`}>{c.unread > 9 ? '9+' : c.unread}</span>}
                  </Link>
                ))}
              </div>
            )}
        </div>
        <div className="thread-col">
          {id ? <Thread key={id} id={id} onChanged={list.reload} /> : <div className="thread"><Empty icon="chat" title="Selecione uma conversa" text="Escolha uma conversa ao lado para atender o comprador." /></div>}
        </div>
      </div>
    </div>
  );
}
