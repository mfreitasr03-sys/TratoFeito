import { useEffect, useState } from 'react';
import { Badge, Empty, ErrorBox, Kpi, Modal, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L, brl, dateShort } from '../../lib/format';
import { useSession } from '../../lib/session';

interface Plan { id: string; code: string; name: string; description?: string; priceCents: number; billingInterval: 'month' | 'year'; maxVehicles: number | null; maxMembers: number | null; maxPhotosPerVehicle: number | null; features: string[]; checkoutAvailable?: boolean }
const per = (i: string) => (i === 'year' ? 'ano' : 'mês');

function Meter({ label, used, max }: { label: string; used: number; max: number | null }) {
  const pct = max ? Math.min(100, Math.round((used / max) * 100)) : 0;
  return (
    <div className="s-mgmt-meter">
      <div className="row between small"><span>{label}</span><b>{used}{max ? ` / ${max}` : ' · sem limite'}</b></div>
      <div className="bar-track" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={max ?? undefined} aria-label={label}><div className={`bar-fill ${pct >= 90 ? 'red' : ''}`} style={{ width: `${max ? pct : 0}%` }} /></div>
    </div>
  );
}

export default function Billing() {
  const { store } = useSession();
  const toast = useToast();
  const isOwner = store?.role === 'owner';
  const sub = useFetch<any>('/billing/subscription');
  const plans = useFetch<{ plans: Plan[] }>('/plans');
  const pays = useFetch<{ payments: any[] }>('/billing/payments');
  const [pick, setPick] = useState<Plan | null>(null);
  const [cancel, setCancel] = useState(false);
  const [busy, setBusy] = useState(false);

  const reloadAll = () => { sub.reload(); pays.reload(); };
  const stripeOn = sub.data?.paymentProvider === 'stripe';
  const managed = Boolean(sub.data?.managedByStripe);

  // Retorno do checkout: o webhook pode levar alguns segundos; recarrega algumas vezes.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search).get('checkout');
    if (!q) return;
    window.history.replaceState({}, '', window.location.pathname);
    if (q === 'cancel') { toast('Checkout cancelado — nenhuma cobrança foi feita.', 'info'); return; }
    toast('Pagamento recebido. Confirmando a assinatura…', 'success');
    let n = 0; const t = setInterval(() => { reloadAll(); if (++n >= 5) clearInterval(t); }, 3000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkout = async (planId: string) => {
    setBusy(true);
    try { const r = await api<{ url: string }>('/billing/checkout', { body: { planId } }); window.location.assign(r.url); }
    catch (e) { toast(errMsg(e), 'error'); setBusy(false); }
  };
  const portal = async () => {
    setBusy(true);
    try { const r = await api<{ url: string }>('/billing/portal', { method: 'POST' }); window.location.assign(r.url); }
    catch (e) { toast(errMsg(e), 'error'); setBusy(false); }
  };
  const subscribe = async () => {
    if (!pick) return; setBusy(true);
    try { await api('/billing/subscribe', { body: { planId: pick.id } }); toast(pick.priceCents ? 'Plano contratado — cobrança pendente de confirmação' : 'Plano ativado', 'success'); setPick(null); reloadAll(); }
    catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };
  const doCancel = async () => {
    setBusy(true);
    try { await api('/billing/cancel', { method: 'POST' }); toast('Cancelamento agendado para o fim do período', 'success'); setCancel(false); reloadAll(); }
    catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); }
  };

  if (sub.loading || plans.loading) return <PageLoading />;
  if (sub.error) return <ErrorBox msg={sub.error} retry={sub.reload} />;
  const s = sub.data.subscription;
  const lim = sub.data.limits, use = sub.data.usage;
  const hasPending = pays.data?.payments.some((p) => p.status === 'pending');
  return (
    <div className="col" style={{ gap: 18 }}>
      <div className="page-head"><h1>Assinatura</h1></div>
      {stripeOn ? (
        <div className="alert info" role="note">Pagamentos processados com segurança pelo <b>Stripe</b>. Os dados do cartão nunca passam pela Trato Feito.</div>
      ) : (
      <div className="alert info" role="note">
        <b>Como o pagamento funciona hoje:</b> a plataforma ainda não tem gateway de pagamento integrado. Planos gratuitos ativam na hora; planos pagos geram uma cobrança <b>pendente</b> e a assinatura só fica ativa após a confirmação do pagamento pela equipe da plataforma. Nenhuma cobrança é feita automaticamente.
      </div>
      )}

      <section className="card" aria-label="Plano atual">
        {s ? (
          <>
            <div className="card-title"><div><div className="muted small">Plano contratado</div><h2>{s.planName}</h2></div>
              <Badge tone={s.status === 'active' ? 'green' : s.status === 'past_due' ? 'amber' : 'gray'}>{L.subStatus[s.status] ?? s.status}</Badge></div>
            <div className="kpis" style={{ marginBottom: 14 }}>
              <Kpi label="Valor" value={brl(s.priceCents)} sub={`por ${per(s.billingInterval)}`} />
              <Kpi label="Início do período" value={dateShort(s.currentPeriodStart)} />
              <Kpi label="Renovação" value={dateShort(s.currentPeriodEnd)} sub={s.cancelAtPeriodEnd ? 'Cancela no fim do período' : 'Renova ao fim do período'} tone={s.cancelAtPeriodEnd ? 'alert' : ''} />
            </div>
            {s.status === 'past_due' && <div className="alert" role="alert" style={{ marginBottom: 12 }}>Pagamento pendente. Enquanto não for confirmado, novos cadastros ficam bloqueados.</div>}
            <h3 style={{ marginBottom: 8 }}>Uso e limites</h3>
            <div className="col"><Meter label="Veículos ativos" used={use.vehicles} max={lim?.vehicles ?? null} /><Meter label="Usuários da equipe" used={use.members} max={lim?.members ?? null} />
              <p className="small muted">Fotos por veículo: {lim?.photosPerVehicle ? `até ${lim.photosPerVehicle}` : 'sem limite'}</p></div>
            {s.features?.length > 0 && <ul className="small muted" style={{ margin: '10px 0 0', paddingLeft: 18 }}>{s.features.map((f: string) => <li key={f}>{f}</li>)}</ul>}
            <div className="row" style={{ marginTop: 14, gap: 8, flexWrap: 'wrap' }}>
              {isOwner && managed && <button className="btn btn-primary btn-sm" disabled={busy} onClick={portal}>Gerenciar pagamento</button>}
              {isOwner && !s.cancelAtPeriodEnd && <button className="btn btn-ghost btn-sm" onClick={() => setCancel(true)}>Cancelar renovação</button>}
            </div>
          </>
        ) : (
          <>
            <div className="card-title"><h2>Sem assinatura</h2></div>
            <p className="muted small">Sem plano contratado a loja opera sem limites durante a implantação. Uso atual: {use.vehicles} veículos, {use.members} usuários.</p>
          </>
        )}
      </section>

      <section aria-label="Planos disponíveis">
        <div className="section-head"><h2>Planos disponíveis</h2></div>
        {!isOwner && <p className="small muted" style={{ marginBottom: 8 }}>Apenas o proprietário da loja pode contratar ou trocar de plano.</p>}
        {plans.data?.plans.length ? <div className="s-mgmt-plans">{plans.data.plans.map((p) => {
          const current = s?.planCode === p.code;
          return (
            <div key={p.id} className={`card s-mgmt-plan ${current ? 'current' : ''}`}>
              <div className="row between"><h3>{p.name}</h3>{current && <Badge tone="green">Atual</Badge>}</div>
              <div className="price" style={{ fontSize: 26 }}>{p.priceCents ? brl(p.priceCents) : 'Grátis'}{p.priceCents > 0 && <small className="muted" style={{ fontSize: 13, fontWeight: 500 }}> /{per(p.billingInterval)}</small>}</div>
              {p.description && <p className="small muted">{p.description}</p>}
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>
                <li>{p.maxVehicles ? `Até ${p.maxVehicles} veículos` : 'Veículos ilimitados'}</li><li>{p.maxMembers ? `Até ${p.maxMembers} usuários` : 'Usuários ilimitados'}</li>
                <li>{p.maxPhotosPerVehicle ? `Até ${p.maxPhotosPerVehicle} fotos por veículo` : 'Fotos ilimitadas'}</li>{p.features.map((f) => <li key={f}>{f}</li>)}
              </ul>
              {isOwner && (stripeOn && p.priceCents > 0
                ? (p.checkoutAvailable
                  ? <button className="btn btn-primary btn-block" disabled={current || busy || managed} onClick={() => checkout(p.id)}>{current ? 'Plano atual' : managed ? 'Troca pelo portal de pagamento' : 'Assinar com cartão'}</button>
                  : <button className="btn btn-block" disabled>Indisponível no momento</button>)
                : <button className="btn btn-primary btn-block" disabled={current || hasPending || managed} onClick={() => setPick(p)}>{current ? 'Plano atual' : s ? 'Trocar para este plano' : 'Contratar'}</button>)}
            </div>);
        })}</div> : <Empty icon="card" title="Nenhum plano disponível" />}
        {hasPending && isOwner && <p className="small muted" style={{ marginTop: 8 }}>Há uma cobrança pendente: aguarde a confirmação antes de trocar de plano novamente.</p>}
      </section>

      <section className="card flush" aria-label="Histórico de pagamentos">
        <div style={{ padding: 16 }} className="card-title"><h2>Histórico de pagamentos</h2></div>
        {pays.data?.payments.length ? <div className="table-wrap"><table className="table"><thead><tr><th>Data</th><th className="num">Valor</th><th>Status</th><th>Pago em</th></tr></thead>
          <tbody>{pays.data.payments.map((p) => <tr key={p.id}><td>{dateShort(p.createdAt)}</td><td className="num">{brl(p.amountCents)}</td><td><Badge tone={p.status === 'paid' ? 'green' : p.status === 'pending' ? 'amber' : 'red'}>{L.payStatus[p.status] ?? p.status}</Badge></td><td>{p.paidAt ? dateShort(p.paidAt) : '—'}</td></tr>)}</tbody></table></div>
          : <div style={{ padding: '0 16px 16px' }}><p className="muted small">Nenhum pagamento registrado.</p></div>}
      </section>

      {pick && <Modal title={s ? 'Trocar de plano' : 'Contratar plano'} onClose={() => setPick(null)}>
        <div className="col">
          <p>Plano <b>{pick.name}</b> — {pick.priceCents ? `${brl(pick.priceCents)} por ${per(pick.billingInterval)}` : 'gratuito'}.</p>
          {pick.priceCents > 0 ? <div className="alert info">Será criada uma cobrança <b>pendente</b>. O plano atual é encerrado agora e o novo fica “Pagamento pendente” até a confirmação.</div> : <div className="alert ok">Plano gratuito: ativação imediata.</div>}
          <button className="btn btn-primary" disabled={busy} onClick={subscribe}>{busy ? 'Processando…' : 'Confirmar'}</button>
        </div></Modal>}
      {cancel && <Modal title="Cancelar renovação" onClose={() => setCancel(false)}>
        <div className="col"><p>A assinatura continua válida até {dateShort(s?.currentPeriodEnd)} e não será renovada.</p>
          <button className="btn btn-red" disabled={busy} onClick={doCancel}>Confirmar cancelamento</button></div></Modal>}
    </div>
  );
}
