import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Badge, Empty, ErrorBox, PageLoading, Spinner, errMsg, useFetch, useRealtime, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { ago, brl, dateTime } from '../../lib/format';
import { useSession } from '../../lib/session';
import type { Conversation, Message } from '../../lib/types';

function Thread({ id, onChanged }: { id: string; onChanged: () => void }) {
  const { me, refreshSummary } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const [conv, setConv] = useState<Conversation | null>(null);
  const [msgs, setMsgs] = useState<Message[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const d = await api<{ conversation: Conversation; messages: Message[] }>(`/chat/conversations/${id}`);
      setConv(d.conversation); setMsgs(d.messages); setErr(null);
      refreshSummary(); onChanged();
    } catch (e) { setErr(errMsg(e)); } finally { setLoading(false); }
  }, [id]); // eslint-disable-line
  useEffect(() => { setConv(null); setMsgs([]); load(); }, [load]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs.length]);
  useRealtime((ev, data) => { if (data?.conversationId === id) load(true); });

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const r = await api<{ message: Message }>(`/chat/conversations/${id}/messages`, { body: { body } });
      setMsgs((m) => (m.some((x) => x.id === r.message.id) ? m : [...m, r.message]));
      setText(''); onChanged();
    } catch (e) { toast(errMsg(e), 'error'); } finally { setSending(false); }
  };

  if (loading && !conv) return <div className="thread"><PageLoading /></div>;
  if (err || !conv) return <div className="thread" style={{ padding: 16 }}><ErrorBox msg={err ?? 'Conversa não encontrada'} retry={() => load()} /></div>;
  const v = conv.vehicle;
  return (
    <div className="thread">
      <div className="thread-head">
        <button className="btn btn-ghost btn-icon btn-sm back-btn" aria-label="Voltar às conversas" onClick={() => nav('/conversas')}><Icon name="left" size={20} /></button>
        <Avatar name={conv.store.name} src={conv.store.logoUrl} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="bold truncate">{conv.store.name}</div>
          {v && <Link to={`/veiculo/${v.id}`} className="xs muted truncate" style={{ display: 'block' }}>{v.title} · {brl(v.priceCents)}</Link>}
        </div>
        {v && v.status !== 'published' && <Badge tone={v.status === 'sold' ? 'red' : 'amber'}>{v.status === 'sold' ? 'Vendido' : v.status === 'reserved' ? 'Reservado' : 'Indisponível'}</Badge>}
      </div>
      <div className="msgs" aria-live="polite">
        {msgs.map((m) => (
          <div key={m.id} className={`bubble ${m.senderId === me?.user.id ? 'me' : ''}`}>
            {m.senderId !== me?.user.id && <div className="xs bold">{m.senderName}</div>}
            {m.body}<time dateTime={m.createdAt}>{dateTime(m.createdAt)}{m.senderId === me?.user.id && m.readAt ? ' · lida' : ''}</time>
          </div>
        ))}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <textarea className="textarea" rows={1} maxLength={2000} placeholder="Escreva uma mensagem" aria-label="Mensagem" value={text}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <button className="btn btn-primary btn-icon" type="submit" disabled={!text.trim() || sending} aria-label="Enviar">{sending ? <Spinner /> : <Icon name="send" size={20} />}</button>
      </form>
    </div>
  );
}

export default function Chats() {
  const { id } = useParams();
  const list = useFetch<{ conversations: Conversation[] }>('/chat/conversations');
  useRealtime(() => list.reload());
  const convs = list.data?.conversations ?? [];

  return (
    <div>
      <div className="page-head"><h1>Conversas</h1></div>
      <div className={`chat-layout ${id ? 'has-thread' : ''}`}>
        <div className="conv-col card" style={{ padding: 0, overflow: 'hidden' }}>
          {list.loading && !list.data ? <PageLoading /> : list.error ? <div style={{ padding: 12 }}><ErrorBox msg={list.error} retry={list.reload} /></div>
            : !convs.length ? <Empty icon="chat" title="Nenhuma conversa" text="Solicite contato em um veículo para falar com a loja." action={<Link to="/explorar" className="btn btn-primary">Explorar veículos</Link>} />
            : (
              <div className="conv-list">
                {convs.map((c) => (
                  <Link key={c.id} to={`/conversas/${c.id}`} className={`conv ${c.id === id ? 'active' : ''}`}>
                    <Avatar name={c.store.name} src={c.store.logoUrl} />
                    <div className="conv-body">
                      <div className="row between"><span className="bold truncate">{c.store.name}</span><span className="xs muted">{ago(c.lastMessageAt)}</span></div>
                      {c.vehicle && <div className="xs muted truncate">{c.vehicle.title}</div>}
                      <div className="small truncate" style={{ fontWeight: c.unread ? 700 : 400 }}>{c.lastBody ?? 'Sem mensagens'}</div>
                    </div>
                    {c.unread > 0 && <span className="dot" style={{ position: 'static' }} aria-label={`${c.unread} não lidas`}>{c.unread > 9 ? '9+' : c.unread}</span>}
                  </Link>
                ))}
              </div>
            )}
        </div>
        <div className="thread-col">
          {id ? <Thread id={id} onChanged={list.reload} /> : <div className="thread"><Empty icon="chat" title="Selecione uma conversa" text="Escolha uma conversa ao lado para ver as mensagens." /></div>}
        </div>
      </div>
    </div>
  );
}
