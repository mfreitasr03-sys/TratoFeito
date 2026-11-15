import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { errMsg, Field } from '../components/ui';
import { ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { AuthShell } from './Login';

export default function Register() {
  const { me, register } = useSession();
  const nav = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/';
  const [f, setF] = useState({ name: '', email: '', password: '', phone: '', city: '', state: '' });
  const [terms, setTerms] = useState(false);
  const [error, setError] = useState(''); const [fields, setFields] = useState<Record<string, string>>({}); const [busy, setBusy] = useState(false);
  if (me) return <Navigate to={from} replace />;
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError(''); setFields({});
    try {
      await register({ name: f.name.trim(), email: f.email.trim(), password: f.password, phone: f.phone || undefined, city: f.city || undefined, state: f.state || undefined, acceptTerms: true });
      nav(from, { replace: true });
    } catch (err) {
      setError(errMsg(err));
      if (err instanceof ApiError && err.details) setFields(Object.fromEntries(Object.entries(err.details as Record<string, string[]>).map(([k, v]) => [k, v[0]])));
    } finally { setBusy(false); }
  };
  return (
    <AuthShell title="Criar conta" subtitle="Uma conta para comprar e, se quiser, também vender.">
      <form className="col" onSubmit={submit} noValidate>
        {error && <div className="alert" role="alert">{error}</div>}
        <Field label="Nome completo" error={fields.name}><input className="input" autoComplete="name" required value={f.name} onChange={set('name')} /></Field>
        <Field label="E-mail" error={fields.email}><input className="input" type="email" autoComplete="email" inputMode="email" required value={f.email} onChange={set('email')} /></Field>
        <Field label="Senha" hint="Mínimo de 8 caracteres" error={fields.password}><input className="input" type="password" autoComplete="new-password" required value={f.password} onChange={set('password')} /></Field>
        <div className="form-grid two">
          <Field label="Telefone (opcional)"><input className="input" type="tel" autoComplete="tel" inputMode="tel" value={f.phone} onChange={set('phone')} /></Field>
          <div className="form-grid two" style={{ gridTemplateColumns: '2fr 1fr' }}>
            <Field label="Cidade"><input className="input" autoComplete="address-level2" value={f.city} onChange={set('city')} /></Field>
            <Field label="UF"><input className="input" maxLength={2} autoComplete="address-level1" value={f.state} onChange={(e) => setF({ ...f, state: e.target.value.toUpperCase() })} /></Field>
          </div>
        </div>
        <label className="check"><input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} />
          <span>Li e aceito os termos de uso e o tratamento dos meus dados conforme a LGPD.</span></label>
        <button className="btn btn-primary btn-block" disabled={busy || !terms || !f.name || !f.email || !f.password}>{busy ? 'Criando…' : 'Criar conta'}</button>
      </form>
      <p className="center muted">Já tem conta? <Link to="/entrar" state={{ from }}>Entrar</Link></p>
    </AuthShell>
  );
}
