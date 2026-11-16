import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { errMsg } from '../components/ui';
import { api } from '../lib/api';
import { useSession } from '../lib/session';
import { AuthShell } from './Login';

export default function ConfirmEmail() {
  const token = useSearchParams()[0].get('token') ?? '';
  const { me, reload } = useSession();
  const [state, setState] = useState<'loading' | 'ok' | 'error'>(token ? 'loading' : 'error');
  const [error, setError] = useState(token ? '' : 'Link inválido.');
  const started = useRef(false); // o token é de uso único: não confirmar duas vezes (StrictMode)
  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    api('/auth/verify-email', { body: { token } })
      .then(() => { setState('ok'); if (me) reload(); })
      .catch((e) => { setError(errMsg(e)); setState('error'); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);
  return (
    <AuthShell title="Confirmação de e-mail" subtitle="Verificando o seu link…">
      {state === 'loading' && <p className="muted" role="status">Confirmando…</p>}
      {state === 'ok' && <div className="col"><div className="alert ok" role="status">E-mail confirmado. Obrigado!</div><Link to={me ? '/' : '/entrar'} className="btn btn-primary btn-block">{me ? 'Continuar' : 'Entrar'}</Link></div>}
      {state === 'error' && <div className="col"><div className="alert" role="alert">{error}</div><Link to={me ? '/perfil' : '/entrar'} className="btn btn-primary btn-block">{me ? 'Pedir novo link no perfil' : 'Entrar para pedir novo link'}</Link></div>}
    </AuthShell>
  );
}
