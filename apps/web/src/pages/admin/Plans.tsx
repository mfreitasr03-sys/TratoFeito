import { useState } from 'react';
import { Badge, Empty, ErrorBox, Field, Modal, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { brl, centsToReais, reaisToCents } from '../../lib/format';

interface Plan { id: string; code: string; name: string; description?: string | null; priceCents: number; currency: string; billingInterval: 'month' | 'year'; maxVehicles: number | null; maxMembers: number | null; maxPhotosPerVehicle: number | null; features: string[]; isActive: boolean; stripePriceId?: string | null }

const lim = (v: number | null) => (v == null ? 'Ilimitado' : String(v));
const toLimit = (s: string) => (s.trim() === '' ? null : Math.max(1, parseInt(s, 10) || 1));

function PlanForm({ plan, onClose, onDone }: { plan: Plan | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({
    code: plan?.code ?? '', name: plan?.name ?? '', description: plan?.description ?? '', price: centsToReais(plan?.priceCents ?? 0) || '0',
    interval: plan?.billingInterval ?? 'month', maxVehicles: plan?.maxVehicles?.toString() ?? '', maxMembers: plan?.maxMembers?.toString() ?? '',
    maxPhotos: plan?.maxPhotosPerVehicle?.toString() ?? '', features: (plan?.features ?? []).join('\n'), isActive: plan?.isActive ?? true, stripePriceId: plan?.stripePriceId ?? '',
  });
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f, v: string | boolean) => setF((p) => ({ ...p, [k]: v }));

  const save = async () => {
    const priceCents = reaisToCents(f.price || '0');
    if (!Number.isFinite(priceCents) || priceCents < 0) { setErr('Preço inválido'); return; }
    const body: Record<string, unknown> = {
      name: f.name.trim(), description: f.description.trim() || undefined, priceCents, billingInterval: f.interval,
      maxVehicles: toLimit(f.maxVehicles), maxMembers: toLimit(f.maxMembers), maxPhotosPerVehicle: toLimit(f.maxPhotos),
      features: f.features.split('\n').map((s) => s.trim()).filter(Boolean), isActive: f.isActive,
      stripePriceId: f.stripePriceId.trim() || null,
    };
    setBusy(true); setErr('');
    try {
      if (plan) await api(`/admin/plans/${plan.id}`, { method: 'PATCH', body });
      else await api('/admin/plans', { body: { ...body, code: f.code.trim() } });
      toast(plan ? 'Plano atualizado' : 'Plano criado', 'success'); onDone(); onClose();
    } catch (e) { setErr(errMsg(e)); setBusy(false); }
  };

  return (
    <Modal title={plan ? `Editar plano · ${plan.code}` : 'Novo plano'} onClose={onClose} wide>
      <div className="a-form-grid">
        {!plan && <Field label="Código" hint="Minúsculas, números, - e _"><input className="input" value={f.code} onChange={(e) => set('code', e.target.value)} /></Field>}
        <Field label="Nome"><input className="input" value={f.name} onChange={(e) => set('name', e.target.value)} /></Field>
        <Field label="Preço (R$)"><input className="input" inputMode="decimal" value={f.price} onChange={(e) => set('price', e.target.value)} /></Field>
        <Field label="Cobrança"><select className="select" value={f.interval} onChange={(e) => set('interval', e.target.value)}><option value="month">Mensal</option><option value="year">Anual</option></select></Field>
        <Field label="Máx. veículos" hint="Vazio = ilimitado"><input className="input" inputMode="numeric" value={f.maxVehicles} onChange={(e) => set('maxVehicles', e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Máx. membros" hint="Vazio = ilimitado"><input className="input" inputMode="numeric" value={f.maxMembers} onChange={(e) => set('maxMembers', e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Máx. fotos por veículo" hint="Vazio = ilimitado"><input className="input" inputMode="numeric" value={f.maxPhotos} onChange={(e) => set('maxPhotos', e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Disponível para contratação"><select className="select" value={f.isActive ? '1' : '0'} onChange={(e) => set('isActive', e.target.value === '1')}><option value="1">Ativo</option><option value="0">Inativo</option></select></Field>
      </div>
      <Field label="Price ID do Stripe" hint="Opcional. Cole o ID (price_...) do Stripe; valor, moeda e periodicidade são conferidos ao salvar. Sem vínculo, o plano não pode ser pago online."><input className="input" placeholder="price_..." value={f.stripePriceId} onChange={(e) => set('stripePriceId', e.target.value)} /></Field>
      <Field label="Descrição"><textarea className="textarea" rows={2} maxLength={500} value={f.description} onChange={(e) => set('description', e.target.value)} /></Field>
      <Field label="Recursos (um por linha)"><textarea className="textarea" rows={4} value={f.features} onChange={(e) => set('features', e.target.value)} /></Field>
      {err && <div className="alert" role="alert">{err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
        <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
        <button className="btn btn-primary" disabled={busy} onClick={save}>Salvar plano</button>
      </div>
    </Modal>
  );
}

export default function Plans() {
  const { data, loading, error, reload } = useFetch<{ plans: Plan[] }>('/admin/plans');
  const [edit, setEdit] = useState<Plan | 'new' | null>(null);
  if (loading && !data) return <PageLoading />;
  return (
    <div>
      <div className="page-head">
        <div><h1>Planos</h1><p className="muted small">Preços e limites configuráveis — nenhum valor fixo no código</p></div>
        <button className="btn btn-primary" onClick={() => setEdit('new')}>Novo plano</button>
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {data && !data.plans.length && <Empty icon="tag" title="Nenhum plano cadastrado" text="Crie o primeiro plano para que as lojas possam assinar." />}
      <div className="a-plans">
        {data?.plans.map((p) => (
          <div className="card" key={p.id}>
            <div className="card-title"><h3>{p.name}</h3><Badge tone={p.isActive ? 'green' : 'gray'}>{p.isActive ? 'Ativo' : 'Inativo'}</Badge></div>
            <div style={{ fontSize: 24, fontWeight: 800 }}>{brl(p.priceCents)}<span className="muted small"> / {p.billingInterval === 'year' ? 'ano' : 'mês'}</span></div>
            <p className="small muted">{p.code}{p.description ? ` · ${p.description}` : ''}</p>
            {p.stripePriceId && <p className="small"><Badge tone="green">Stripe vinculado</Badge></p>}
            <ul className="small" style={{ paddingLeft: 18 }}>
              <li>Veículos: {lim(p.maxVehicles)}</li><li>Membros: {lim(p.maxMembers)}</li><li>Fotos por veículo: {lim(p.maxPhotosPerVehicle)}</li>
              {p.features.map((x) => <li key={x}>{x}</li>)}
            </ul>
            <button className="btn btn-ghost btn-sm" onClick={() => setEdit(p)}>Editar</button>
          </div>
        ))}
      </div>
      {edit && <PlanForm plan={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onDone={reload} />}
    </div>
  );
}
