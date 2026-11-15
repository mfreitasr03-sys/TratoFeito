import { useEffect, useState, type FormEvent } from 'react';
import { Avatar, Badge, ErrorBox, Field, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { L } from '../../lib/format';
import { useSession } from '../../lib/session';

const empty = { name: '', description: '', phone: '', whatsapp: '', email: '', city: '', state: '', address: '' };

export default function Settings() {
  const { store, reload } = useSession();
  const toast = useToast();
  const d = useFetch<{ store: any; role: string }>('/stores/current');
  const [f, setF] = useState(empty);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Record<string, string>>({});
  const canEdit = store?.role !== 'seller';
  useEffect(() => { const s = d.data?.store; if (s) setF({ name: s.name ?? '', description: s.description ?? '', phone: s.phone ?? '', whatsapp: s.whatsapp ?? '', email: s.email ?? '', city: s.city ?? '', state: s.state ?? '', address: s.address ?? '' }); }, [d.data]);
  const set = (k: keyof typeof empty) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });

  const save = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr({});
    try {
      const body: Record<string, string> = { name: f.name };
      for (const k of ['description', 'phone', 'whatsapp', 'city', 'state', 'address'] as const) if (f[k] !== '') body[k] = f[k];
      if (f.email) body.email = f.email;
      await api('/stores/current', { method: 'PATCH', body });
      toast('Dados da loja atualizados', 'success'); d.reload(); reload();
    } catch (x: any) {
      toast(errMsg(x), 'error');
      if (x?.details) setErr(Object.fromEntries(Object.entries(x.details as Record<string, string[]>).map(([k, v]) => [k, v[0]])));
    } finally { setBusy(false); }
  };

  if (d.loading) return <PageLoading />;
  if (d.error) return <ErrorBox msg={d.error} retry={d.reload} />;
  const s = d.data!.store;
  return (
    <div className="col" style={{ gap: 16, maxWidth: 760 }}>
      <div className="page-head"><h1>Configurações da loja</h1><Badge>{L.role[d.data!.role]}</Badge></div>
      {!canEdit && <div className="alert info" role="note">Somente gerentes e o proprietário podem editar os dados da loja.</div>}
      <section className="card">
        <div className="row" style={{ marginBottom: 14 }}>
          <Avatar name={s.name} src={s.logoUrl} size="lg" />
          <div className="grow"><b>{s.name}</b><div className="small muted">Página pública: /loja/{s.slug}</div>
            <div className="xs faint">Envio de logotipo indisponível por enquanto.</div></div>
        </div>
        <form className="col" onSubmit={save}>
          <fieldset disabled={!canEdit || busy} style={{ border: 0, padding: 0, margin: 0, display: 'contents' }}>
            <Field label="Nome da loja" error={err.name}><input className="input" required minLength={2} value={f.name} onChange={set('name')} /></Field>
            <Field label="Descrição" error={err.description}><textarea className="textarea" maxLength={1000} value={f.description} onChange={set('description')} /></Field>
            <div className="form-grid two">
              <Field label="Telefone" error={err.phone}><input className="input" type="tel" value={f.phone} onChange={set('phone')} /></Field>
              <Field label="WhatsApp" error={err.whatsapp}><input className="input" type="tel" value={f.whatsapp} onChange={set('whatsapp')} /></Field>
              <Field label="E-mail comercial" error={err.email}><input className="input" type="email" value={f.email} onChange={set('email')} /></Field>
              <Field label="Endereço" error={err.address}><input className="input" value={f.address} onChange={set('address')} /></Field>
              <Field label="Cidade" error={err.city}><input className="input" value={f.city} onChange={set('city')} /></Field>
              <Field label="UF" error={err.state}><input className="input" maxLength={2} value={f.state} onChange={(e) => setF({ ...f, state: e.target.value.toUpperCase() })} /></Field>
            </div>
            {canEdit && <button className="btn btn-primary">{busy ? 'Salvando…' : 'Salvar alterações'}</button>}
          </fieldset>
        </form>
      </section>
    </div>
  );
}
