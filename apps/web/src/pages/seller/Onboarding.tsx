import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Field, errMsg, useToast } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { useSession } from '../../lib/session';

export default function Onboarding() {
  const { me, reload, setStoreId } = useSession();
  const nav = useNavigate(); const toast = useToast();
  const [f, setF] = useState({ companyName: '', cnpj: '', storeName: '', description: '', phone: '', whatsapp: '', email: '', city: me?.user.city ?? '', state: me?.user.state ?? '', address: '' });
  const [err, setErr] = useState(''); const [fields, setFields] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const hasStore = !!me?.stores.length;

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(''); setFields({});
    const body = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]).filter(([, v]) => v !== ''));
    try {
      const out = await api<{ store: { id: string } }>('/stores', { body });
      await reload(); setStoreId(out.store.id);
      toast('Loja criada! Bem-vindo ao ambiente Lojista.', 'success');
      nav('/lojista', { replace: true });
    } catch (e2) {
      setErr(errMsg(e2));
      if (e2 instanceof ApiError && e2.details) setFields(Object.fromEntries(Object.entries(e2.details as Record<string, string[]>).map(([k, v]) => [k, v[0]])));
    } finally { setBusy(false); }
  };

  return (
    <div style={{ maxWidth: 760, margin: '0 auto' }}>
      <div className="page-head"><div><h1>{hasStore ? 'Cadastrar outra empresa e loja' : 'Cadastre sua loja'}</h1>
        <p className="muted">Você usa a mesma conta: ao concluir, o ambiente Lojista é liberado sem novo login.</p></div></div>
      <form className="card col" onSubmit={submit} noValidate>
        {err && <div className="alert" role="alert">{err}</div>}
        <h3>Empresa</h3>
        <div className="form-grid two">
          <Field label="Razão social / nome da empresa *" error={fields.companyName}><input className="input" required value={f.companyName} onChange={set('companyName')} autoComplete="organization" /></Field>
          <Field label="CNPJ (opcional)" error={fields.cnpj}><input className="input" inputMode="numeric" value={f.cnpj} onChange={set('cnpj')} /></Field>
        </div>
        <div className="divider" /><h3>Primeira loja</h3>
        <Field label="Nome da loja *" error={fields.storeName}><input className="input" required value={f.storeName} onChange={set('storeName')} /></Field>
        <Field label="Descrição" error={fields.description}><textarea className="textarea" value={f.description} onChange={set('description')} placeholder="Conte ao comprador o que a loja oferece" /></Field>
        <div className="form-grid two">
          <Field label="Telefone" error={fields.phone}><input className="input" type="tel" inputMode="tel" value={f.phone} onChange={set('phone')} /></Field>
          <Field label="WhatsApp" error={fields.whatsapp}><input className="input" type="tel" inputMode="tel" value={f.whatsapp} onChange={set('whatsapp')} /></Field>
          <Field label="E-mail comercial" error={fields.email}><input className="input" type="email" value={f.email} onChange={set('email')} /></Field>
          <Field label="Endereço" error={fields.address}><input className="input" value={f.address} onChange={set('address')} autoComplete="street-address" /></Field>
          <Field label="Cidade" error={fields.city}><input className="input" value={f.city} onChange={set('city')} /></Field>
          <Field label="UF" error={fields.state}><input className="input" maxLength={2} value={f.state} onChange={(e) => setF({ ...f, state: e.target.value.toUpperCase() })} /></Field>
        </div>
        <button className="btn btn-primary" disabled={busy || f.companyName.trim().length < 2 || f.storeName.trim().length < 2}>{busy ? 'Criando…' : 'Criar empresa e loja'}</button>
      </form>
    </div>
  );
}
