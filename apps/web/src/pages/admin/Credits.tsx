import { useEffect, useState } from 'react';
import { Badge, ErrorBox, Field, Modal, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { num } from '../../lib/format';

export default function AdminCredits() {
  const toast = useToast();
  const pol = useFetch<any>('/admin/credits/policy');
  const grants = useFetch<any>('/admin/credits/plan-grants');
  const [month, setMonth] = useState(new Date().toISOString().slice(0, 7));
  const usage = useFetch<any>('/admin/credits/usage', { month });
  const [mode, setMode] = useState('unlimited'); const [grant, setGrant] = useState('0'); const [confirm, setConfirm] = useState(false); const [busy, setBusy] = useState(false);
  const [costs, setCosts] = useState<Record<string, string>>({}); const [pg, setPg] = useState<Record<string, string>>({});
  const [adj, setAdj] = useState({ storeId: '', amount: '', reason: '', err: '' });

  useEffect(() => { if (pol.data) { setMode(pol.data.policy.mode); setGrant(String(pol.data.policy.monthlyGrant)); setCosts(Object.fromEntries(pol.data.actions.map((a: any) => [a.code, String(a.cost)]))); } }, [pol.data]);
  useEffect(() => { if (grants.data) setPg(Object.fromEntries(grants.data.items.map((p: any) => [p.planId, p.credits == null ? '' : String(p.credits)]))); }, [grants.data]);

  const run = async (fn: () => Promise<unknown>, ok: string) => { setBusy(true); try { await fn(); toast(ok, 'success'); pol.reload(); grants.reload(); usage.reload(); } catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(false); } };
  const savePolicy = () => run(() => api('/admin/credits/policy', { method: 'PATCH', body: { mode, monthlyGrant: Number(grant) } }), 'Política salva').then(() => setConfirm(false));
  const intOr = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v) : NaN);

  if (pol.error) return <ErrorBox msg={pol.error} retry={pol.reload} />;
  if (!pol.data) return <PageLoading />;
  const dirty = mode !== pol.data.policy.mode || Number(grant) !== pol.data.policy.monthlyGrant;
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Créditos</h1><Badge tone={pol.data.policy.mode === 'unlimited' ? 'green' : 'gray'}>{pol.data.policy.mode === 'unlimited' ? 'Ilimitado (validação)' : 'Cobrado'}</Badge></div>
      <div className="alert info" role="note">Tudo aqui é configuração: nenhum preço ou limite está no código. No modo ilimitado, os usos são apenas registrados com o custo que teriam.</div>

      <section className="card col" style={{ gap: 12 }}>
        <h3>Política</h3>
        <div className="form-grid two">
          <Field label="Modo"><select className="input" value={mode} onChange={(e) => setMode(e.target.value)}><option value="unlimited">Ilimitado (só registra o uso)</option><option value="enforced">Cobrado (debita e bloqueia sem saldo)</option></select></Field>
          <Field label="Concessão padrão por período" hint="Créditos por período de assinatura para planos sem valor próprio. 0 = nenhuma."><input className="input" inputMode="numeric" value={grant} onChange={(e) => setGrant(e.target.value)} /></Field>
        </div>
        <div><button className="btn btn-primary" disabled={!dirty || busy || !Number.isInteger(intOr(grant))} onClick={() => (mode === 'enforced' && pol.data.policy.mode !== 'enforced' ? setConfirm(true) : savePolicy())}>Salvar política</button></div>
      </section>

      <section className="col" style={{ gap: 12 }}>
        <h3>Custo por ação</h3>
        {pol.data.actions.map((a: any) => (
          <div key={a.code} className="card col" style={{ gap: 10 }}>
            <div className="card-title"><div style={{ minWidth: 0 }}><b>{a.label}</b><div className="xs muted">{a.code}</div></div><Badge tone={a.enabled ? 'green' : 'gray'}>{a.enabled ? 'Ativa' : 'Inativa'}</Badge></div>
            <Field label="Custo (créditos)"><input className="input" inputMode="numeric" value={costs[a.code] ?? ''} onChange={(e) => setCosts({ ...costs, [a.code]: e.target.value })} /></Field>
            <div className="row wrap" style={{ gap: 8 }}>
              <button className="btn btn-primary btn-sm" disabled={busy || !Number.isInteger(intOr(costs[a.code] ?? '')) || Number(costs[a.code]) === a.cost} onClick={() => run(() => api(`/admin/credits/actions/${a.code}`, { method: 'PUT', body: { cost: Number(costs[a.code]) } }), 'Custo salvo')}>Salvar custo</button>
              <button className="btn btn-sm" disabled={busy} onClick={() => run(() => api(`/admin/credits/actions/${a.code}`, { method: 'PUT', body: { enabled: !a.enabled } }), a.enabled ? 'Ação desativada' : 'Ação ativada')}>{a.enabled ? 'Desativar ação' : 'Ativar ação'}</button>
            </div>
          </div>))}
      </section>

      <section className="card flush">
        <div className="card-title" style={{ padding: '16px 16px 0' }}><h3>Créditos por plano (por período)</h3></div>
        {!grants.data ? <PageLoading /> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Plano</th><th>Créditos</th><th /></tr></thead>
            <tbody>{grants.data.items.map((p: any) => (
              <tr key={p.planId}><td data-label="Plano">{p.name}<div className="xs muted">{p.code}</div></td>
                <td data-label="Créditos"><input className="input" style={{ maxWidth: 110 }} inputMode="numeric" placeholder="padrão" aria-label={`Créditos do plano ${p.name}`} value={pg[p.planId] ?? ''} onChange={(e) => setPg({ ...pg, [p.planId]: e.target.value })} /></td>
                <td><div className="row" style={{ gap: 6 }}>
                  <button className="btn btn-primary btn-sm" disabled={busy || !Number.isInteger(intOr(pg[p.planId] ?? ''))} onClick={() => run(() => api(`/admin/credits/plan-grants/${p.planId}`, { method: 'PUT', body: { credits: Number(pg[p.planId]) } }), 'Concessão salva')}>Salvar</button>
                  {p.credits != null && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run(() => api(`/admin/credits/plan-grants/${p.planId}`, { method: 'DELETE' }), 'Voltou ao padrão')}>Usar padrão</button>}
                </div></td></tr>))}</tbody>
          </table></div>)}
      </section>

      <section className="card col" style={{ gap: 12 }}>
        <h3>Ajuste manual de saldo</h3>
        <div className="form-grid two">
          <Field label="ID da loja" hint="Copie em Empresas e lojas."><input className="input" value={adj.storeId} onChange={(e) => setAdj({ ...adj, storeId: e.target.value.trim() })} /></Field>
          <Field label="Quantidade (+ concede, − retira)"><input className="input" inputMode="numeric" value={adj.amount} onChange={(e) => setAdj({ ...adj, amount: e.target.value })} /></Field>
        </div>
        <Field label="Motivo (obrigatório, fica no extrato e na auditoria)"><input className="input" value={adj.reason} onChange={(e) => setAdj({ ...adj, reason: e.target.value })} /></Field>
        {adj.err && <div className="alert" role="alert">{adj.err}</div>}
        <div><button className="btn btn-primary" disabled={busy} onClick={async () => {
          const amount = Number(adj.amount);
          if (!/^[0-9a-f-]{36}$/i.test(adj.storeId) || !Number.isInteger(amount) || amount === 0 || adj.reason.trim().length < 3) { setAdj({ ...adj, err: 'Informe o ID da loja, uma quantidade inteira diferente de zero e o motivo.' }); return; }
          setAdj({ ...adj, err: '' });
          await run(() => api('/admin/credits/adjust', { body: { storeId: adj.storeId, amount, reason: adj.reason.trim() } }), 'Ajuste aplicado');
          setAdj({ storeId: '', amount: '', reason: '', err: '' });
        }}>Aplicar ajuste</button></div>
      </section>

      <section className="card col" style={{ gap: 12 }}>
        <div className="row wrap" style={{ justifyContent: 'space-between', gap: 8 }}><h3>Consumo medido</h3>
          <input className="input" type="month" style={{ maxWidth: 170 }} aria-label="Mês" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} /></div>
        {usage.error ? <ErrorBox msg={usage.error} retry={usage.reload} /> : !usage.data ? <PageLoading /> : usage.data.byAction.length === 0 ? <p className="muted small">Nenhum uso registrado neste mês.</p> : (
          <>
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Ação</th><th>Usos</th><th>Lojas</th><th>Usuários</th><th>Custo de referência</th><th>Cobrado</th></tr></thead>
              <tbody>{usage.data.byAction.map((u: any) => <tr key={u.action}><td data-label="Ação">{u.label}</td><td data-label="Usos">{num(u.uses)}</td><td data-label="Lojas">{num(u.stores)}</td><td data-label="Usuários">{num(u.users)}</td><td data-label="Referência">{num(u.wouldCost)}</td><td data-label="Cobrado">{num(u.charged)}</td></tr>)}</tbody>
            </table></div>
            <p className="xs muted">Usos por loja (entre as 100 mais ativas): mediana {usage.data.usesPerStore.median ?? '—'}, P90 {usage.data.usesPerStore.p90 ?? '—'}, máximo {usage.data.usesPerStore.max ?? '—'} · {usage.data.usesPerStore.stores} lojas. Use estes números para calibrar custos e concessões.</p>
          </>)}
      </section>

      {confirm && (
        <Modal title="Ativar cobrança por créditos?" onClose={() => setConfirm(false)}>
          <p>A partir de agora, ações com custo maior que zero <b>debitam o saldo</b> das lojas e são <b>recusadas sem saldo suficiente</b>. Confirme que concessões e custos estão configurados. A mudança fica registrada na auditoria e pode ser revertida a qualquer momento.</p>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
            <button className="btn btn-ghost" onClick={() => setConfirm(false)}>Cancelar</button>
            <button className="btn btn-primary" disabled={busy} onClick={savePolicy}>Ativar cobrança</button>
          </div>
        </Modal>)}
    </div>
  );
}
