import { useState } from 'react';
import { Modal, Field, errMsg, useToast } from '../../components/ui';
import { api } from '../../lib/api';

export const SEARCH = (v: string, set: (s: string) => void, ph: string) =>
  <input className="input" type="search" placeholder={ph} aria-label={ph} value={v} onChange={(e) => set(e.target.value)} />;

/** Confirmação com motivo opcional/obrigatório; executa uma chamada real à API. */
export function ActionModal({ title, text, path, body, method = 'POST', reasonLabel, reasonKey = 'reason', minReason = 0, confirm, tone = 'primary', onClose, onDone }: {
  title: string; text?: string; path: string; body?: Record<string, unknown>; method?: string; reasonLabel?: string; reasonKey?: string; minReason?: number;
  confirm: string; tone?: 'primary' | 'red'; onClose: () => void; onDone: () => void;
}) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const submit = async () => {
    if (reasonLabel && reason.trim().length < minReason) { setErr(`Informe ao menos ${minReason} caracteres`); return; }
    setBusy(true);
    try {
      await api(path, { method, body: { ...body, ...(reasonLabel ? { [reasonKey]: reason.trim() } : {}) } });
      toast('Ação concluída', 'success'); onDone(); onClose();
    } catch (e) { setErr(errMsg(e)); setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose}>
      {text && <p className="muted">{text}</p>}
      {reasonLabel && <Field label={reasonLabel} error={err}><textarea className="textarea" rows={3} maxLength={300} value={reason} onChange={(e) => { setReason(e.target.value); setErr(''); }} /></Field>}
      {!reasonLabel && err && <div className="alert" role="alert">{err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}>
        <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
        <button className={`btn ${tone === 'red' ? 'btn-red' : 'btn-primary'}`} disabled={busy} onClick={submit}>{confirm}</button>
      </div>
    </Modal>
  );
}
