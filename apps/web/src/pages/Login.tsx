import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import markWhite from '../assets/tf-mark-white.png';
import { Icon } from '../components/Icon';
import { errMsg, Field } from '../components/ui';
import { useSession } from '../lib/session';

export function AuthShell({ title, subtitle, children }: { title: string; subtitle: string; children: React.ReactNode }) {
  return (
    <div className="auth-page">
      <section className="auth-hero">
        <img src={markWhite} alt="Trato Feito" />
        <h1>Trato feito, carro na garagem.</h1>
        <p>Compradores e lojistas no mesmo ecossistema: uma conta, dois ambientes, sem novo login.</p>
        <div className="hero-list">
          <div><Icon name="check" size={20} />Descoberta por swipe, busca avançada e comparação</div>
          <div><Icon name="check" size={20} />CRM com pipeline, equipe e indicadores para a loja</div>
          <div><Icon name="check" size={20} />Conversa e negociação dentro da plataforma</div>
        </div>
      </section>
      <section className="auth-card"><div><div><h2 style={{ fontSize: 24 }}>{title}</h2><p className="muted">{subtitle}</p></div>{children}</div></section>
    </div>
  );
}

export default function Login() {
  const { me, login } = useSession();
  const nav = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/';
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('');
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  if (me) return <Navigate to={from} replace />;
  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setError('');
    try { await login(email.trim(), password); nav(from, { replace: true }); } catch (err) { setError(errMsg(err)); } finally { setBusy(false); }
  };
  return (
    <AuthShell title="Entrar" subtitle="Acesse sua conta Trato Feito.">
      <form className="col" onSubmit={submit} noValidate>
        {error && <div className="alert" role="alert">{error}</div>}
        <Field label="E-mail"><input className="input" type="email" autoComplete="email" inputMode="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Field label="Senha"><input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <button className="btn btn-primary btn-block" disabled={busy || !email || !password}>{busy ? 'Entrando…' : 'Entrar'}</button>
        <p className="center small"><Link to="/esqueci-senha">Esqueci minha senha</Link></p>
      </form>
      <p className="center muted">Ainda não tem conta? <Link to="/cadastro" state={{ from }}>Cadastre-se</Link></p>
      <p className="center small"><Link to="/">Continuar sem entrar</Link></p>
    </AuthShell>
  );
}
