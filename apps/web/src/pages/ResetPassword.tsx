import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { errMsg, Field } from '../components/ui';
import { api } from '../lib/api';
import { AuthShell } from './Login';

export default function ResetPassword() {
  const token = useSearchParams()[0].get('token') ?? '';
  const nav = useNavigate();
  const [password, setPassword] = useState(''); const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [done, setDone] = useState(false);
  const mismatch = confirm !== '' && password !== confirm;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await api('/auth/reset-password', { body: { token, password } }); setDone(true); setTimeout(() => nav('/entrar', { replace: true }), 2500); }
    catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };
  return (
    <AuthShell title="Nova senha" subtitle="Escolha uma nova senha para a sua conta.">
      {!token ? (
        <div className="col"><div className="alert" role="alert">Link inválido. Peça uma nova redefinição de senha.</div><Link to="/esqueci-senha" className="btn btn-primary btn-block">Pedir novo link</Link></div>
      ) : done ? (
        <div className="col"><div className="alert ok" role="status">Senha alterada. Por segurança, você foi desconectado de todos os dispositivos. Redirecionando para o login…</div><Link to="/entrar" className="btn btn-primary btn-block">Entrar agora</Link></div>
      ) : (
        <form className="col" onSubmit={submit} noValidate>
          {error && <div className="alert" role="alert">{error} {error.includes('inválido') && <Link to="/esqueci-senha">Pedir novo link</Link>}</div>}
          <Field label="Nova senha" hint="Mínimo de 8 caracteres"><input className="input" type="password" autoComplete="new-password" minLength={8} required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
          <Field label="Confirmar nova senha" error={mismatch ? 'As senhas não coincidem' : undefined}><input className="input" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>
          <button className="btn btn-primary btn-block" disabled={busy || password.length < 8 || password !== confirm}>{busy ? 'Salvando…' : 'Redefinir senha'}</button>
        </form>
      )}
    </AuthShell>
  );
}
