import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Modal, Badge, Field, errMsg, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L, STAGES } from '../../lib/format';

export const stageTone = (s: string) => (s === 'won' ? 'green' : s === 'lost' ? 'red' : s === 'new' ? 'solid' : s === 'negotiation' || s === 'proposal_sent' ? 'amber' : '') as '' | 'green' | 'red' | 'amber' | 'solid';
export const StageBadge = ({ stage }: { stage: string }) => <Badge tone={stageTone(stage)}>{L.stage[stage] ?? stage}</Badge>;

/** Move um lead de etapa, coletando o motivo (Perdido) ou a confirmação (Venda concluída). */
export function MoveStageModal({ leadId, name, stage, hasVehicle, onClose, onDone }: {
  leadId: string; name: string; stage: string; hasVehicle: boolean; onClose: () => void; onDone: (lead: any) => void;
}) {
  const toast = useToast();
  const [reason, setReason] = useState(''); const [sold, setSold] = useState(hasVehicle); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const submit = async () => {
    setBusy(true); setErr('');
    try {
      const lead = await api(`/crm/leads/${leadId}/stage`, { body: { stage, lostReason: stage === 'lost' ? reason.trim() : undefined, markVehicleSold: stage === 'won' ? sold : undefined } });
      toast(`${name}: ${L.stage[stage]}`, 'success'); onDone(lead);
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title={stage === 'lost' ? 'Marcar como perdido' : 'Concluir venda'} onClose={onClose}>
      <div className="col">
        {err && <div className="alert" role="alert">{err}</div>}
        {stage === 'lost' ? (
          <Field label="Motivo da perda" hint="Mínimo de 3 caracteres. Alimenta os relatórios de perdas.">
            <textarea className="textarea" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex.: Comprou em outra loja, financiamento negado…" />
          </Field>
        ) : (
          <>
            <p>Confirmar a venda para <b>{name}</b>?</p>
            {hasVehicle && <label className="check"><input type="checkbox" checked={sold} onChange={(e) => setSold(e.target.checked)} /><span>Marcar o veículo como vendido no estoque e no marketplace</span></label>}
          </>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={onClose}>Cancelar</button>
          <button className={`btn ${stage === 'lost' ? 'btn-red' : 'btn-green'}`} disabled={busy || (stage === 'lost' && reason.trim().length < 3)} onClick={submit}>{busy ? 'Salvando…' : stage === 'lost' ? 'Marcar perdido' : 'Confirmar venda'}</button>
        </div>
      </div>
    </Modal>
  );
}

export const StageSelect = ({ value, onChange, label = 'Mover para…', className = 'select' }: { value: string; onChange: (s: string) => void; label?: string; className?: string }) => (
  <select className={className} aria-label={label} value="" onChange={(e) => e.target.value && onChange(e.target.value)}>
    <option value="">{label}</option>
    {STAGES.filter((s) => s !== value).map((s) => <option key={s} value={s}>{L.stage[s]}</option>)}
  </select>
);

export const LeadLink = ({ id, children }: { id: string; children: React.ReactNode }) => <Link to={`/lojista/leads/${id}`}>{children}</Link>;
export const isManager = (role?: string) => role === 'owner' || role === 'manager';
