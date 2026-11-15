import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { errMsg, Field, Modal, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L } from '../../lib/format';
import { useSession } from '../../lib/session';

/** Retorna uma função que exige login: se não houver sessão, leva para /entrar e volta depois. */
export function useRequireLogin() {
  const { me } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  return () => {
    if (me) return true;
    nav('/entrar', { state: { from: loc.pathname + loc.search } });
    return false;
  };
}

export function useShare() {
  const toast = useToast();
  return async (id: string, title: string) => {
    const url = `${window.location.origin}/veiculo/${id}`;
    try {
      if (navigator.share) await navigator.share({ title, url });
      else { await navigator.clipboard.writeText(url); toast('Link copiado', 'success'); }
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return; // usuário cancelou
      try { await navigator.clipboard.writeText(url); toast('Link copiado', 'success'); } catch { toast('Não foi possível compartilhar', 'error'); return; }
    }
    api(`/market/vehicles/${id}/share`, { method: 'POST' }).catch(() => {});
  };
}

/** Solicitação de contato: cria lead + conversa e leva o comprador ao chat. */
export function ContactModal({ vehicleId, title, source = 'contact_request', onClose }: { vehicleId: string; title: string; source?: string; onClose: () => void }) {
  const { me, reload } = useSession();
  const nav = useNavigate();
  const toast = useToast();
  const [message, setMessage] = useState(`Olá! Tenho interesse no ${title}. Podemos conversar?`);
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const needPhone = !me?.user.phone;
  const send = async () => {
    setBusy(true);
    try {
      const r = await api<{ conversationId: string }>(`/market/vehicles/${vehicleId}/contact`, { body: { message, source, phone: needPhone && phone ? phone : undefined } });
      if (needPhone && phone) reload();
      toast('Contato enviado à loja', 'success');
      nav(`/conversas/${r.conversationId}`);
    } catch (e) { toast(errMsg(e), 'error'); setBusy(false); }
  };
  return (
    <Modal title="Solicitar contato" onClose={onClose}>
      <div className="col">
        <p className="muted small">A loja recebe seu pedido como lead e a conversa acontece aqui, na plataforma.</p>
        <Field label="Mensagem"><textarea className="textarea" value={message} maxLength={1000} onChange={(e) => setMessage(e.target.value)} /></Field>
        {needPhone && <Field label="Telefone para contato (opcional)"><input className="input" type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></Field>}
        <button className="btn btn-primary btn-block" disabled={busy || !message.trim()} onClick={send}><Icon name="send" size={18} />{busy ? 'Enviando…' : 'Enviar'}</button>
      </div>
    </Modal>
  );
}

export function ReportModal({ vehicleId, onClose }: { vehicleId: string; onClose: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('wrong_info');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    try { await api('/market/reports', { body: { vehicleId, reason, details: details || undefined } }); toast('Denúncia enviada. Obrigado!', 'success'); onClose(); }
    catch (e) { toast(errMsg(e), 'error'); setBusy(false); }
  };
  return (
    <Modal title="Denunciar anúncio" onClose={onClose}>
      <div className="col">
        <Field label="Motivo"><select className="select" value={reason} onChange={(e) => setReason(e.target.value)}>{Object.entries(L.reason).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Detalhes (opcional)"><textarea className="textarea" maxLength={1000} value={details} onChange={(e) => setDetails(e.target.value)} /></Field>
        <button className="btn btn-red btn-block" disabled={busy} onClick={send}>{busy ? 'Enviando…' : 'Enviar denúncia'}</button>
      </div>
    </Modal>
  );
}
