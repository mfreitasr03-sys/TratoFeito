import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Badge, Empty, ErrorBox, Field, Modal, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { brl, centsToReais, dateTime, km, L, reaisToCents } from '../../lib/format';
import { useSession } from '../../lib/session';
import type { Vehicle } from '../../lib/types';
import { TRANSITIONS } from './Inventory';
import { isManager } from './core';

type V = Vehicle & { photos: NonNullable<Vehicle['photos']> };
interface VEvent { id: string; type: string; data: any; actorName?: string | null; createdAt: string }

const thisYear = new Date().getFullYear();
const blank = {
  category: 'car', brand: '', model: '', version: '', manufactureYear: String(thisYear), modelYear: String(thisYear), mileage: '0',
  fuel: 'flex', transmission: 'automatic', engine: '', color: '', price: '', description: '', city: '', state: '', features: [] as string[],
};
type Form = typeof blank;

const toForm = (v: V): Form => ({
  category: v.category, brand: v.brand, model: v.model, version: v.version ?? '', manufactureYear: String(v.manufactureYear), modelYear: String(v.modelYear),
  mileage: String(v.mileage), fuel: v.fuel, transmission: v.transmission, engine: v.engine ?? '', color: v.color ?? '', price: centsToReais(v.priceCents),
  description: v.description ?? '', city: v.city ?? '', state: v.state ?? '', features: v.features ?? [],
});

const fieldLabel: Record<string, string> = {
  category: 'Categoria', brand: 'Marca', model: 'Modelo', version: 'Versão', manufactureYear: 'Ano de fabricação', modelYear: 'Ano-modelo', mileage: 'Quilometragem',
  fuel: 'Combustível', transmission: 'Câmbio', engine: 'Motorização', color: 'Cor', priceCents: 'Preço', description: 'Descrição', features: 'Características', city: 'Cidade', state: 'UF',
};
function describeEvent(e: VEvent): string {
  const d = e.data ?? {};
  switch (e.type) {
    case 'created': return `Veículo cadastrado${d.priceCents ? ` por ${brl(d.priceCents)}` : ''}`;
    case 'price_changed': return `Preço alterado de ${brl(d.from)} para ${brl(d.to)}`;
    case 'status_changed': return `Status: ${L.vehicleStatus[d.from] ?? d.from} → ${L.vehicleStatus[d.to] ?? d.to}`;
    case 'photos_added': return `${d.count} foto(s) adicionada(s)`;
    case 'updated': return `Editou: ${Object.keys(d).filter((k) => k !== 'priceCents').map((k) => fieldLabel[k] ?? k).join(', ') || 'preço'}`;
    default: return e.type;
  }
}

export default function VehicleForm() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const { store } = useSession();
  const fileRef = useRef<HTMLInputElement>(null);
  const vq = useFetch<{ vehicle: V }>(id ? `/inventory/vehicles/${id}` : null);
  const ev = useFetch<{ events: VEvent[] }>(id ? `/inventory/vehicles/${id}/events` : null);
  const [form, setForm] = useState<Form>(blank);
  const [vehicle, setVehicle] = useState<V | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formErr, setFormErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [feat, setFeat] = useState('');
  const [preview, setPreview] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => { if (vq.data) { setVehicle(vq.data.vehicle); setForm(toForm(vq.data.vehicle)); setDirty(false); } }, [vq.data]);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setForm((f) => ({ ...f, [k]: v })); setDirty(true); };

  const validate = (): Record<string, string> => {
    const e: Record<string, string> = {};
    if (!form.brand.trim()) e.brand = 'Informe a marca';
    if (!form.model.trim()) e.model = 'Informe o modelo';
    const cents = form.price ? reaisToCents(form.price) : NaN;
    if (!Number.isFinite(cents) || cents <= 0) e.price = 'Informe um preço válido';
    const my = Number(form.manufactureYear), yy = Number(form.modelYear);
    if (!(my >= 1950 && my <= thisYear + 1)) e.manufactureYear = `Entre 1950 e ${thisYear + 1}`;
    if (!(yy >= 1950 && yy <= thisYear + 2)) e.modelYear = `Entre 1950 e ${thisYear + 2}`;
    if (!(Number(form.mileage) >= 0)) e.mileage = 'Quilometragem inválida';
    if (form.state && form.state.trim().length !== 2) e.state = 'Use 2 letras (ex.: RJ)';
    return e;
  };
  const payload = () => ({
    category: form.category, brand: form.brand.trim(), model: form.model.trim(), version: form.version.trim() || null,
    manufactureYear: Number(form.manufactureYear), modelYear: Number(form.modelYear), mileage: Math.round(Number(form.mileage) || 0),
    fuel: form.fuel, transmission: form.transmission, engine: form.engine.trim() || null, color: form.color.trim() || null,
    priceCents: reaisToCents(form.price), description: form.description.trim() || null, features: form.features,
    city: form.city.trim() || null, state: form.state.trim() ? form.state.trim().toUpperCase() : null,
  });

  /** Salva (cria ou atualiza). Devolve o veículo salvo ou null em caso de erro. */
  const save = async (): Promise<V | null> => {
    const e = validate(); setErrs(e); setFormErr('');
    if (Object.keys(e).length) { setFormErr('Corrija os campos destacados.'); return null; }
    setBusy(true);
    try {
      const r = vehicle
        ? await api<{ vehicle: V }>(`/inventory/vehicles/${vehicle.id}`, { method: 'PATCH', body: payload() })
        : await api<{ vehicle: V }>('/inventory/vehicles', { body: payload() });
      setVehicle(r.vehicle); setForm(toForm(r.vehicle)); setDirty(false);
      if (id) ev.reload();
      return r.vehicle;
    } catch (err) { setFormErr(errMsg(err)); return null; } finally { setBusy(false); }
  };

  const onSave = async (ev_: FormEvent) => {
    ev_.preventDefault();
    const wasNew = !vehicle;
    const v = await save();
    if (!v) return;
    toast(wasNew ? 'Rascunho criado. Agora adicione as fotos.' : 'Alterações salvas', 'success');
    if (wasNew) nav(`/lojista/estoque/${v.id}`, { replace: true });
  };

  const changeStatus = async (to: string) => {
    if (!vehicle || !to) return;
    if (dirty && !(await save())) return;
    setBusy(true);
    try {
      const r = await api<{ vehicle: V }>(`/inventory/vehicles/${vehicle.id}/status`, { body: { status: to } });
      setVehicle(r.vehicle); toast(`Status: ${L.vehicleStatus[to]}`, 'success'); ev.reload();
    } catch (err) { setFormErr(errMsg(err)); } finally { setBusy(false); }
  };
  const publish = async () => {
    // Novo veículo: salva primeiro; depois exige ao menos uma foto (regra do servidor).
    const v = await save();
    if (!v) return;
    if (!v.photos.length) { toast('Adicione ao menos uma foto para publicar.', 'error'); if (!id) nav(`/lojista/estoque/${v.id}`, { replace: true }); return; }
    setBusy(true);
    try {
      const r = await api<{ vehicle: V }>(`/inventory/vehicles/${v.id}/status`, { body: { status: 'published' } });
      setVehicle(r.vehicle); toast('Anúncio publicado no marketplace', 'success'); ev.reload();
      if (!id) nav(`/lojista/estoque/${v.id}`, { replace: true });
    } catch (err) { setFormErr(errMsg(err)); } finally { setBusy(false); }
  };

  /* ---- fotos ---- */
  const applyPhotos = (r: { vehicle: V }) => setVehicle((cur) => (cur ? { ...cur, ...r.vehicle } : r.vehicle));
  const upload = async (files: FileList | File[]) => {
    if (!vehicle) return;
    const list = Array.from(files).filter((f) => f.type.startsWith('image/'));
    if (!list.length) { toast('Selecione arquivos de imagem', 'error'); return; }
    if (list.some((f) => f.size > 8 * 1024 * 1024)) { toast('Cada imagem deve ter até 8 MB', 'error'); return; }
    const fd = new FormData(); list.forEach((f) => fd.append('photos', f));
    setUploading(true);
    try { applyPhotos(await api<{ vehicle: V }>(`/inventory/vehicles/${vehicle.id}/photos`, { form: fd })); toast(`${list.length} foto(s) enviada(s)`, 'success'); ev.reload(); }
    catch (err) { toast(errMsg(err), 'error'); } finally { setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const move = async (idx: number, dir: -1 | 1) => {
    if (!vehicle) return;
    const ids = vehicle.photos.map((p) => p.id); const j = idx + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    try { applyPhotos(await api(`/inventory/vehicles/${vehicle.id}/photos/order`, { method: 'PUT', body: { photoIds: ids } })); } catch (err) { toast(errMsg(err), 'error'); }
  };
  const primary = async (pid: string) => {
    if (!vehicle) return;
    try { applyPhotos(await api(`/inventory/vehicles/${vehicle.id}/photos/${pid}/primary`, { method: 'POST', body: {} })); toast('Foto principal definida', 'success'); } catch (err) { toast(errMsg(err), 'error'); }
  };
  const removePhoto = async (pid: string) => {
    if (!vehicle) return;
    try { applyPhotos(await api(`/inventory/vehicles/${vehicle.id}/photos/${pid}`, { method: 'DELETE' })); } catch (err) { toast(errMsg(err), 'error'); }
  };

  const addFeature = () => {
    const f = feat.trim();
    if (!f) return;
    if (form.features.some((x) => x.toLowerCase() === f.toLowerCase())) { setFeat(''); return; }
    if (form.features.length >= 40) { toast('Máximo de 40 características', 'error'); return; }
    set('features', [...form.features, f.slice(0, 60)]); setFeat('');
  };

  if (id && vq.loading) return <PageLoading />;
  if (id && vq.error) return <div><ErrorBox msg={vq.error} retry={vq.reload} /><Link to="/lojista/estoque" className="btn btn-ghost" style={{ marginTop: 12 }}>Voltar ao estoque</Link></div>;

  const photos = vehicle?.photos ?? [];
  const cover = photos.find((p) => p.isPrimary)?.url ?? photos[0]?.url ?? null;
  const title = `${form.brand || 'Marca'} ${form.model || 'Modelo'}${form.version ? ` ${form.version}` : ''}`;
  const next = vehicle ? TRANSITIONS[vehicle.status] ?? [] : [];
  const canPublish = !vehicle || ['draft', 'pending'].includes(vehicle.status);

  const Preview = () => (
    <article className="vcard" aria-label="Pré-visualização do anúncio" style={{ maxWidth: 380 }}>
      <div className="vcard-img">{cover ? <img src={cover} alt={title} /> : <div className="ph"><Icon name={form.category === 'motorcycle' ? 'moto' : 'car'} size={56} /></div>}</div>
      <div className="vcard-body">
        <div className="vcard-title truncate">{title}</div>
        <div className="vcard-price">{form.price && Number.isFinite(reaisToCents(form.price)) ? brl(reaisToCents(form.price)) : 'R$ —'}</div>
        <div className="vcard-meta"><span>{form.modelYear}</span><span>{km(Number(form.mileage) || 0)}</span><span>{L.fuel[form.fuel]}</span><span>{L.transmission[form.transmission]}</span></div>
        {(form.city || form.state) && <div className="vcard-sub"><Icon name="pin" size={13} style={{ verticalAlign: '-2px' }} /> {form.city}{form.state ? `/${form.state.toUpperCase()}` : ''}</div>}
        {form.features.length > 0 && <div className="row wrap" style={{ gap: 6 }}>{form.features.slice(0, 6).map((f) => <Badge key={f}>{f}</Badge>)}</div>}
        {form.description && <p className="small muted" style={{ whiteSpace: 'pre-wrap' }}>{form.description.slice(0, 220)}{form.description.length > 220 ? '…' : ''}</p>}
        <div className="vcard-store"><Icon name="store" size={16} /><span className="truncate">{store?.name}</span></div>
      </div>
    </article>
  );

  const err = (k: string) => errs[k];
  return (
    <div>
      <div className="page-head">
        <div className="row"><Link to="/lojista/estoque" className="btn btn-ghost btn-icon btn-sm" aria-label="Voltar ao estoque"><Icon name="left" size={18} /></Link>
          <div><h1>{vehicle ? 'Editar veículo' : 'Novo veículo'}</h1>{vehicle && <div className="row" style={{ marginTop: 4 }}><Badge tone={vehicle.status === 'published' ? 'green' : vehicle.status === 'reserved' ? 'amber' : 'gray'}>{L.vehicleStatus[vehicle.status]}</Badge><span className="small muted">{vehicle.viewsCount} visualizações · {vehicle.favoritesCount} favoritos</span></div>}</div></div>
        <button type="button" className="btn btn-ghost s-core-detail-only-mobile" onClick={() => setPreview(true)}><Icon name="eye" size={18} />Pré-visualizar</button>
      </div>

      <form onSubmit={onSave} noValidate>
        <div className="s-core-form-layout">
          <div className="col" style={{ gap: 16 }}>
            {formErr && <div className="alert" role="alert">{formErr}</div>}

            <section className="card col">
              <div className="card-title"><h2>Dados do veículo</h2></div>
              <div className="grid-2">
                <Field label="Categoria"><select className="select" value={form.category} onChange={(e) => set('category', e.target.value)}>{Object.entries(L.category).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label="Cor"><input className="input" value={form.color} maxLength={40} onChange={(e) => set('color', e.target.value)} /></Field>
                <Field label="Marca *" error={err('brand')}><input className="input" value={form.brand} maxLength={60} aria-invalid={!!err('brand')} onChange={(e) => set('brand', e.target.value)} /></Field>
                <Field label="Modelo *" error={err('model')}><input className="input" value={form.model} maxLength={80} aria-invalid={!!err('model')} onChange={(e) => set('model', e.target.value)} /></Field>
                <Field label="Versão"><input className="input" value={form.version} maxLength={120} onChange={(e) => set('version', e.target.value)} /></Field>
                <Field label="Motorização" hint="Ex.: 1.0 Turbo"><input className="input" value={form.engine} maxLength={60} onChange={(e) => set('engine', e.target.value)} /></Field>
                <Field label="Ano de fabricação *" error={err('manufactureYear')}><input className="input" inputMode="numeric" value={form.manufactureYear} aria-invalid={!!err('manufactureYear')} onChange={(e) => set('manufactureYear', e.target.value.replace(/\D/g, '').slice(0, 4))} /></Field>
                <Field label="Ano-modelo *" error={err('modelYear')}><input className="input" inputMode="numeric" value={form.modelYear} aria-invalid={!!err('modelYear')} onChange={(e) => set('modelYear', e.target.value.replace(/\D/g, '').slice(0, 4))} /></Field>
                <Field label="Quilometragem *" error={err('mileage')}><input className="input" inputMode="numeric" value={form.mileage} aria-invalid={!!err('mileage')} onChange={(e) => set('mileage', e.target.value.replace(/\D/g, '').slice(0, 7))} /></Field>
                <Field label="Preço (R$) *" error={err('price')} hint="Ex.: 85.900,00"><input className="input" inputMode="decimal" value={form.price} aria-invalid={!!err('price')} onChange={(e) => set('price', e.target.value.replace(/[^\d.,]/g, ''))} /></Field>
                <Field label="Combustível"><select className="select" value={form.fuel} onChange={(e) => set('fuel', e.target.value)}>{Object.entries(L.fuel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label="Câmbio"><select className="select" value={form.transmission} onChange={(e) => set('transmission', e.target.value)}>{Object.entries(L.transmission).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
                <Field label="Cidade" hint="Em branco: usa a cidade da loja"><input className="input" value={form.city} maxLength={80} onChange={(e) => set('city', e.target.value)} /></Field>
                <Field label="UF" error={err('state')}><input className="input" value={form.state} maxLength={2} aria-invalid={!!err('state')} onChange={(e) => set('state', e.target.value.replace(/[^a-zA-Z]/g, '').toUpperCase())} /></Field>
              </div>
            </section>

            <section className="card col">
              <div className="card-title"><h2>Descrição e características</h2></div>
              <Field label="Descrição" hint={`${form.description.length}/4000`}><textarea className="textarea" rows={5} maxLength={4000} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="Descreva o estado do veículo, revisões, procedência… Use apenas informações verdadeiras." /></Field>
              <div className="s-core-unavailable small" title="A geração de descrição por IA ainda não está disponível nesta versão."><Icon name="zap" size={16} />Gerar descrição com IA — indisponível nesta versão</div>
              <Field label="Características" hint="Pressione Enter para adicionar (ex.: Ar-condicionado)">
                <div className="row"><input className="input" value={feat} maxLength={60} onChange={(e) => setFeat(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFeature(); } }} />
                  <button type="button" className="btn btn-ghost" onClick={addFeature} disabled={!feat.trim()}>Adicionar</button></div>
              </Field>
              {form.features.length > 0 && <div className="row wrap">{form.features.map((f) => (
                <span key={f} className="s-core-feature">{f}<button type="button" aria-label={`Remover ${f}`} onClick={() => set('features', form.features.filter((x) => x !== f))}><Icon name="close" size={14} /></button></span>))}</div>}
            </section>

            <section className="card col">
              <div className="card-title"><h2>Fotografias</h2>{vehicle && <span className="small muted">{photos.length} foto(s)</span>}</div>
              {!vehicle ? (
                <div className="alert info"><Icon name="info" size={16} style={{ verticalAlign: '-3px' }} /> Salve o rascunho para liberar o envio de fotos. A primeira foto vira a principal.</div>
              ) : (
                <>
                  <label className="dropzone" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); upload(e.dataTransfer.files); }}>
                    <Icon name="upload" size={28} /><div className="bold">{uploading ? 'Enviando…' : 'Toque para escolher fotos ou arraste aqui'}</div><div className="small">JPG, PNG ou WebP · até 8 MB cada · até 20 por envio</div>
                    <input ref={fileRef} type="file" accept="image/*" multiple hidden disabled={uploading} onChange={(e) => e.target.files && upload(e.target.files)} />
                  </label>
                  {photos.length > 0 && <div className="photo-grid">{photos.map((p, i) => (
                    <div key={p.id} className={`photo ${p.isPrimary ? 'primary' : ''}`}>
                      <img src={p.url} alt={`Foto ${i + 1}`} loading="lazy" />
                      {p.isPrimary && <span className="ribbon"><Badge tone="green">Principal</Badge></span>}
                      <div className="photo-tools">
                        <button type="button" aria-label="Mover para antes" disabled={i === 0} onClick={() => move(i, -1)}><Icon name="left" size={16} /></button>
                        <button type="button" aria-label="Definir como principal" disabled={p.isPrimary} onClick={() => primary(p.id)}><Icon name="check" size={16} /></button>
                        <button type="button" aria-label="Mover para depois" disabled={i === photos.length - 1} onClick={() => move(i, 1)}><Icon name="right" size={16} /></button>
                        <button type="button" aria-label="Remover foto" onClick={() => removePhoto(p.id)}><Icon name="trash" size={16} /></button>
                      </div>
                    </div>))}</div>}
                </>
              )}
            </section>

            <div className="row wrap" style={{ position: 'sticky', bottom: 'calc(var(--tabbar-h) + var(--safe-b) + 8px)', background: 'var(--surface)', padding: 10, borderRadius: 14, border: '1px solid var(--line)', boxShadow: 'var(--shadow-2)', zIndex: 5 }}>
              <button type="submit" className="btn btn-primary grow" disabled={busy}>{busy ? 'Salvando…' : vehicle ? 'Salvar alterações' : 'Salvar rascunho'}</button>
              {canPublish && <button type="button" className="btn btn-green grow" disabled={busy} onClick={publish}><Icon name="check" size={18} />Publicar</button>}
            </div>
          </div>

          <aside className="col s-core-sticky" style={{ gap: 16 }}>
            {vehicle && (
              <section className="card col">
                <div className="card-title"><h2>Disponibilidade</h2></div>
                <p className="small muted">Alterações de status sincronizam na hora com o marketplace.</p>
                <select className="select" aria-label="Alterar status" value="" disabled={busy || !next.length} onChange={(e) => changeStatus(e.target.value)}>
                  <option value="">{L.vehicleStatus[vehicle.status]} — alterar…</option>
                  {next.map((s) => <option key={s} value={s}>{s === 'archived' ? 'Arquivar' : `→ ${L.vehicleStatus[s]}`}</option>)}
                </select>
                {!isManager(store?.role) && <p className="xs faint">Somente gerentes e proprietários podem excluir veículos (na tela de Estoque).</p>}
              </section>
            )}
            <section className="card col">
              <div className="card-title"><h2>Pré-visualização</h2></div>
              <Preview />
            </section>
            {vehicle && (
              <section className="card col">
                <div className="card-title"><h2>Histórico de alterações</h2></div>
                {ev.loading && !ev.data ? <p className="muted small">Carregando…</p> : !ev.data?.events.length ? <Empty icon="history" title="Sem registros" /> : (
                  <ul className="s-core-timeline">{ev.data.events.map((e) => (
                    <li key={e.id}><div className="small">{describeEvent(e)}</div><div className="xs faint">{dateTime(e.createdAt)}{e.actorName ? ` · ${e.actorName}` : ''}</div></li>))}</ul>
                )}
              </section>
            )}
          </aside>
        </div>
      </form>

      {preview && <Modal title="Pré-visualização do anúncio" onClose={() => setPreview(false)}><Preview /></Modal>}
    </div>
  );
}
