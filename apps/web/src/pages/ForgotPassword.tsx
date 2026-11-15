import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { errMsg, Field } from '../components/ui';
import { api } from '../lib/api';
import { AuthShell } from './Login';

export default function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false); const [sent, setSent] = useState(false); const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api('/auth/forgot-password', { body: { email: email.trim() } }); setSent(true); } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };
  return (
    <AuthShell title="Esqueci minha senha" subtitle="Informe o e-mail da sua conta para receber o link de redefinição.">
      {sent ? (
        <div className="col">
          <div className="alert ok" role="status">Se existir uma conta com <b>{email.trim()}</b>, enviamos as instruções. O link vale por 60 minutos e só pode ser usado uma vez. Confira também a caixa de spam.</div>
          <Link to="/entrar" className="btn btn-primary btn-block">Voltar para entrar</Link>
        </div>
      ) : (
        <form className="col" onSubmit={submit} noValidate>
          {error && <div className="alert" role="alert">{error}</div>}
          <Field label="E-mail"><input className="input" type="email" autoComplete="email" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <button className="btn btn-primary btn-block" disabled={busy || !email.includes('@')}>{busy ? 'Enviando…' : 'Enviar link de redefinição'}</button>
          <p className="center small"><Link to="/entrar">Voltar para entrar</Link></p>
        </form>
      )}
    </AuthShell>
  );
}
