import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Avatar, Badge, ErrorBox, PageLoading, Spinner, errMsg, useDebounced, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { ago, brl, dateShort, L } from '../../lib/format';
import type { Lead } from '../../lib/types';
import { useTeam } from './Leads';
import { MoveStageModal, StageSelect } from './core';

type Column = { stage: string; leads: Lead[] };

/**
 * Pipeline de vendas (Kanban). Toda mudança de etapa passa pela API e é persistida;
 * a UI é otimista e reverte se o servidor recusar. Em telas sem mouse, o seletor
 * "Mover para…" de cada cartão faz o papel do arrastar-e-soltar.
 */
export default function Pipeline() {
  const toast = useToast();
  const team = useTeam();
  const [q, setQ] = useState(''); const [assignedTo, setAssignedTo] = useState('');
  const dq = useDebounced(q).trim().toLowerCase();
  const { data, loading, error, reload, setData } = useFetch<{ columns: Column[] }>('/crm/pipeline');
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [pending, setPending] = useState<{ lead: Lead; stage: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const columns = useMemo(() => (data?.columns ?? []).map((c) => ({
    ...c,
    leads: c.leads.filter((l) =>
      (!assignedTo || (assignedTo === 'none' ? !l.assignedTo : l.assignedTo === assignedTo)) &&
      (!dq || [l.name, l.email, l.phone, l.vehicle?.title].some((v) => v?.toLowerCase().includes(dq)))),
  })), [data, dq, assignedTo]);

  const total = columns.reduce((n, c) => n + c.leads.length, 0);
  const find = (id: string) => data?.columns.flatMap((c) => c.leads).find((l) => l.id === id);

  const relocate = (id: string, stage: string) => setData((d) => {
    if (!d) return d;
    const lead = d.columns.flatMap((c) => c.leads).find((l) => l.id === id);
    if (!lead) return d;
    return { columns: d.columns.map((c) => ({ ...c, leads: c.stage === stage ? [{ ...lead, stage }, ...c.leads.filter((l) => l.id !== id)] : c.leads.filter((l) => l.id !== id) })) };
  });

  const request = async (lead: Lead, stage: string) => {
    if (lead.stage === stage) return;
    // Venda concluída e Perdido exigem confirmação / motivo.
    if (stage === 'won' || stage === 'lost') { setPending({ lead, stage }); return; }
    const snapshot = data;
    relocate(lead.id, stage); setBusyId(lead.id);
    try { await api(`/crm/leads/${lead.id}/stage`, { body: { stage } }); toast(`${lead.name}: ${L.stage[stage]}`, 'success'); }
    catch (e) { setData(snapshot); toast(errMsg(e), 'error'); }
    finally { setBusyId(null); reload(); }
  };

  return (
    <div>
      <div className="page-head">
        <div><h1>Pipeline</h1><p className="muted">{data ? `${total} lead(s) no funil` : ' '}</p></div>
        <Link to="/lojista/leads" className="btn btn-ghost"><Icon name="users" size={18} />Ver lista</Link>
      </div>
      <div className="s-core-toolbar">
        <input className="input grow-search" type="search" placeholder="Buscar nome, e-mail, telefone, veículo…" aria-label="Buscar no pipeline" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="select" aria-label="Filtrar por responsável" value={assignedTo} onChange={(e) => setAssignedTo(e.target.value)}>
          <option value="">Todos os responsáveis</option><option value="none">Sem responsável</option>
          {team.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
        </select>
        {loading && data && <Spinner />}
      </div>

      {loading && !data ? <PageLoading /> : error ? <ErrorBox msg={error} retry={reload} /> : (
        <div className="s-core-kanban-wrap">
          <div className="kanban" role="list" aria-label="Etapas do funil de vendas">
            {columns.map((col) => (
              <section key={col.stage} role="listitem" aria-label={L.stage[col.stage]}
                className={`kcol ${col.stage === 'won' ? 'won' : col.stage === 'lost' ? 'lost' : ''} ${over === col.stage ? 'over' : ''}`}
                onDragOver={(e) => { if (dragId) { e.preventDefault(); setOver(col.stage); } }}
                onDragLeave={() => setOver((o) => (o === col.stage ? null : o))}
                onDrop={(e) => { e.preventDefault(); const lead = dragId ? find(dragId) : null; setOver(null); setDragId(null); if (lead) request(lead, col.stage); }}>
                <div className="kcol-head"><span>{L.stage[col.stage]}</span><Badge tone={col.stage === 'won' ? 'green' : col.stage === 'lost' ? 'red' : 'gray'}>{col.leads.length}</Badge></div>
                <div className="kcol-body">
                  {!col.leads.length && <div className="xs faint" style={{ padding: '10px 6px' }}>Nenhum lead</div>}
                  {col.leads.map((l) => (
                    <article key={l.id} className={`kcard ${dragId === l.id ? 'dragging' : ''}`} draggable={busyId !== l.id}
                      onDragStart={(e) => { setDragId(l.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', l.id); }}
                      onDragEnd={() => { setDragId(null); setOver(null); }}>
                      <Link to={`/lojista/leads/${l.id}`} className="s-core-kcard col" style={{ gap: 6 }}>
                        <div className="row"><Avatar name={l.name} /><div className="grow" style={{ minWidth: 0 }}><div className="bold truncate">{l.name}</div><div className="xs faint">{L.source[l.source] ?? l.source} · {ago(l.createdAt)}</div></div>{l.unreadMessages > 0 && <span className="dot" style={{ position: 'static' }} aria-label={`${l.unreadMessages} mensagens não lidas`}>{l.unreadMessages}</span>}</div>
                        {l.vehicle && <div className="small truncate">{l.vehicle.title}<span className="muted"> · {brl(l.vehicle.priceCents)}</span></div>}
                        <div className="row wrap" style={{ gap: 6 }}>
                          {l.assigneeName ? <span className="xs muted"><Icon name="user" size={12} /> {l.assigneeName}</span> : <Badge tone="amber">Sem responsável</Badge>}
                          {l.nextFollowupAt && <Badge tone="amber">Retorno {dateShort(l.nextFollowupAt)}</Badge>}
                          {l.lostReason && <span className="xs" style={{ color: 'var(--red-700)' }}>{l.lostReason}</span>}
                        </div>
                      </Link>
                      <StageSelect value={l.stage} onChange={(s) => request(l, s)} label="Mover para…" className="select" />
                    </article>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}

      {pending && <MoveStageModal leadId={pending.lead.id} name={pending.lead.name} stage={pending.stage} hasVehicle={!!pending.lead.vehicle}
        onClose={() => setPending(null)} onDone={() => { setPending(null); reload(); }} />}
    </div>
  );
}

