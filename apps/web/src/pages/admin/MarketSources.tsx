import { useEffect, useState } from 'react';
import { Badge, Empty, ErrorBox, Field, Modal, PageLoading, Tabs, errMsg, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { dateTime, num } from '../../lib/format';

const TERMS: Record<string, { label: string; tone: '' | 'green' | 'red' | 'gray' }> = { approved: { label: 'Termos aprovados', tone: 'green' }, unverified: { label: 'Termos não verificados', tone: 'gray' }, restricted: { label: 'Uso restrito', tone: 'red' } };
const UP: Record<string, string> = { ready: 'Aguardando coleta', ingested: 'Processado', failed: 'Falhou', superseded: 'Substituído' };
const USES: [string, string][] = [['store', 'Armazenar os dados'], ['display', 'Exibir anúncios individuais'], ['aggregate', 'Usar em indicadores agregados'], ['redistribute', 'Redistribuir']];

export default function AdminMarketSources() {
  const d = useFetch<any>('/admin/market/sources');
  const [create, setCreate] = useState(false);
  const [manage, setManage] = useState<any>(null);
  if (d.error) return <ErrorBox msg={d.error} retry={d.reload} />;
  if (!d.data) return <PageLoading />;
  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="page-head"><h1>Fontes de mercado</h1><button className="btn btn-primary" onClick={() => setCreate(true)}>Novo parceiro</button></div>
      <div className="alert info" role="note">Nenhuma fonte externa coleta dados sem contrato aprovado aqui. Qualquer parceiro que envie um arquivo de estoque (CSV) pode ser cadastrado, com o seu próprio mapeamento de colunas.</div>
      {d.data.sources.length === 0 ? <Empty icon="trend" title="Nenhuma fonte" text="Cadastre um parceiro para começar." /> : (
        <div className="radar-grid">
          {d.data.sources.map((s: any) => (
            <section key={s.id} className="card radar-card">
              <div className="card-title"><h3 className="truncate">{s.name}</h3><Badge tone={TERMS[s.termsStatus]?.tone}>{TERMS[s.termsStatus]?.label ?? s.termsStatus}</Badge></div>
              <p className="small muted">{s.code} · {s.kind === 'partner_feed' ? 'Feed de parceiro' : s.kind === 'internal' ? 'Fonte interna' : 'API de terceiros'} · {s.enabled ? 'coleta habilitada' : 'coleta desabilitada'}</p>
              <div className="radar-meta xs muted">
                <span>{num(s.listings.observed)} anúncios observados de {num(s.listings.total)}</span>
                {s.lastRun && <span>Última coleta: {s.lastRun.status === 'succeeded' ? (s.lastRun.complete ? 'concluída' : 'Concluída — amostra (não representa o mercado completo)') : s.lastRun.status === 'failed' ? 'falhou' : 'parcial'} em {dateTime(s.lastRun.startedAt)}</span>}
              </div>
              {s.kind === 'partner_feed' && <div><button className="btn" onClick={() => setManage(s)}>Gerenciar</button></div>}
            </section>
          ))}
        </div>
      )}
      {create && <CreateModal onClose={() => setCreate(false)} onDone={() => { setCreate(false); d.reload(); }} />}
      {manage && <ManageModal source={manage} onClose={() => { setManage(null); d.reload(); }} />}
    </div>
  );
}

function CreateModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [code, setCode] = useState(''); const [name, setName] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true); setErr('');
    try { await api('/admin/market/sources', { method: 'POST', body: { code: code.trim(), name: name.trim() } }); toast('Parceiro cadastrado (sem termos aprovados)', 'success'); onDone(); }
    catch (e) { setErr(errMsg(e)); setBusy(false); }
  };
  return (
    <Modal title="Novo parceiro" onClose={onClose}>
      <p className="muted small">O parceiro nasce desabilitado e sem termos aprovados: nada é guardado até você aprovar o contrato.</p>
      <Field label="Nome"><input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} /></Field>
      <Field label="Código" hint="Minúsculas, números, hífen ou sublinhado (2 a 40). Não pode ser alterado."><input className="input" value={code} onChange={(e) => setCode(e.target.value.toLowerCase())} maxLength={40} /></Field>
      {err && <div className="alert" role="alert">{err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}><button className="btn" onClick={onClose}>Cancelar</button><button className="btn btn-primary" disabled={busy || name.trim().length < 2 || code.trim().length < 2} onClick={submit}>Cadastrar</button></div>
    </Modal>
  );
}

type Tab = 'contract' | 'mapping' | 'files';
function ManageModal({ source, onClose }: { source: any; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('contract');
  const feed = useFetch<any>(`/admin/market/sources/${source.id}/feed`);
  const [cur, setCur] = useState(source);
  return (
    <Modal title={source.name} onClose={onClose} wide>
      <Tabs value={tab} onChange={setTab} items={[{ id: 'contract', label: 'Contrato' }, { id: 'mapping', label: 'Mapeamento' }, { id: 'files', label: 'Arquivos' }]} />
      {tab === 'contract' && <Contract source={cur} onSaved={setCur} />}
      {feed.error && <ErrorBox msg={feed.error} retry={feed.reload} />}
      {!feed.data && !feed.error ? <PageLoading /> : feed.data && (
        <>
          {tab === 'mapping' && <Mapping source={cur} feed={feed.data} onSaved={feed.reload} />}
          {tab === 'files' && <Files source={cur} feed={feed.data} onChanged={feed.reload} />}
        </>
      )}
    </Modal>
  );
}

function Contract({ source, onSaved }: { source: any; onSaved: (s: any) => void }) {
  const toast = useToast();
  const [status, setStatus] = useState(source.termsStatus); const [ref, setRef] = useState(source.termsReference ?? '');
  const [uses, setUses] = useState<Record<string, boolean>>({ store: false, display: false, aggregate: false, redistribute: false, ...source.allowedUses });
  const [enabled, setEnabled] = useState(Boolean(source.enabled)); const [thr, setThr] = useState(String(source.missedRunsThreshold ?? 3));
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setErr('');
    try {
      const s = await api<any>(`/admin/market/sources/${source.id}`, { method: 'PATCH', body: { termsStatus: status, ...(ref.trim() ? { termsReference: ref.trim() } : {}), allowedUses: uses, enabled: status === 'approved' && enabled, missedRunsThreshold: Number(thr) } });
      onSaved({ ...source, ...s }); toast('Contrato salvo', 'success');
    } catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <div className="col" style={{ gap: 12, marginTop: 12 }}>
      <div className="form-grid two">
        <Field label="Situação dos termos"><select className="input" value={status} onChange={(e) => setStatus(e.target.value)}><option value="unverified">Não verificados</option><option value="approved">Aprovados</option><option value="restricted">Uso restrito</option></select></Field>
        <Field label="Referência do contrato" hint="Obrigatória para aprovar (documento, número ou data do aceite)."><input className="input" value={ref} onChange={(e) => setRef(e.target.value)} maxLength={500} /></Field>
      </div>
      <div className="col" style={{ gap: 6 }}>{USES.map(([k, label]) => <label key={k} className="check"><input type="checkbox" checked={uses[k]} onChange={(e) => setUses({ ...uses, [k]: e.target.checked })} /><span>{label}</span></label>)}</div>
      <div className="form-grid two">
        <label className="check"><input type="checkbox" checked={enabled} disabled={status !== 'approved'} onChange={(e) => setEnabled(e.target.checked)} /><span>Coleta habilitada (exige termos aprovados e permissão de armazenar)</span></label>
        <Field label="Coletas completas sem ver o anúncio" hint="Antes de deixar de considerá-lo observado."><input className="input" inputMode="numeric" value={thr} onChange={(e) => setThr(e.target.value)} /></Field>
      </div>
      {err && <div className="alert" role="alert">{err}</div>}
      <div><button className="btn btn-primary" disabled={busy || !/^\d+$/.test(thr)} onClick={save}>Salvar contrato</button></div>
    </div>
  );
}

function Mapping({ source, feed, onSaved }: { source: any; feed: any; onSaved: () => void }) {
  const toast = useToast();
  const c = feed.config;
  const [map, setMap] = useState<Record<string, string>>({}); const [delim, setDelim] = useState('auto'); const [unit, setUnit] = useState('reais');
  const [dCat, setDCat] = useState(''); const [dSeller, setDSeller] = useState(''); const [dState, setDState] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { if (c) { setMap(c.mapping); setDelim(c.delimiter); setUnit(c.priceUnit); setDCat(c.defaults.category ?? ''); setDSeller(c.defaults.sellerType ?? ''); setDState(c.defaults.state ?? ''); } }, [c]);
  const save = async () => {
    setBusy(true); setErr('');
    const mapping = Object.fromEntries(Object.entries(map).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
    const defaults = { ...(dCat ? { category: dCat } : {}), ...(dSeller ? { sellerType: dSeller } : {}), ...(dState.trim() ? { state: dState.trim().toUpperCase() } : {}) };
    try { await api(`/admin/market/sources/${source.id}/feed`, { method: 'PUT', body: { delimiter: delim, mapping, defaults, priceUnit: unit } }); toast('Mapeamento salvo', 'success'); onSaved(); }
    catch (e) { setErr(errMsg(e)); } finally { setBusy(false); }
  };
  return (
    <div className="col" style={{ gap: 12, marginTop: 12 }}>
      <p className="muted small">Informe, para cada campo, o nome da coluna no arquivo do parceiro (maiúsculas e acentos não importam). Campos opcionais podem ficar em branco.</p>
      <div className="form-grid two">
        {Object.entries<string>(feed.fields).map(([f, help]) => (
          <Field key={f} label={f} hint={help}><input className="input" value={map[f] ?? ''} onChange={(e) => setMap({ ...map, [f]: e.target.value })} maxLength={120} /></Field>
        ))}
      </div>
      <div className="form-grid two">
        <Field label="Separador"><select className="input" value={delim} onChange={(e) => setDelim(e.target.value)}><option value="auto">Detectar automaticamente</option><option value=";">Ponto e vírgula (;)</option><option value=",">Vírgula (,)</option><option value={'\t'}>Tabulação</option><option value="|">Barra vertical (|)</option></select></Field>
        <Field label="Unidade do preço"><select className="input" value={unit} onChange={(e) => setUnit(e.target.value)}><option value="reais">Reais (ex.: 89.900,00)</option><option value="cents">Centavos (ex.: 8990000)</option></select></Field>
        <Field label="Categoria padrão" hint="Usada quando o arquivo não tem a coluna."><select className="input" value={dCat} onChange={(e) => setDCat(e.target.value)}><option value="">Nenhuma</option><option value="car">Carro</option><option value="motorcycle">Moto</option></select></Field>
        <Field label="Tipo de vendedor padrão"><select className="input" value={dSeller} onChange={(e) => setDSeller(e.target.value)}><option value="">Não informado</option><option value="dealer">Loja</option><option value="private">Particular</option></select></Field>
        <Field label="UF padrão" hint="Opcional."><input className="input" value={dState} onChange={(e) => setDState(e.target.value)} maxLength={2} /></Field>
      </div>
      {err && <div className="alert" role="alert">{err}</div>}
      <div><button className="btn btn-primary" disabled={busy} onClick={save}>Salvar mapeamento</button></div>
    </div>
  );
}

function Files({ source, feed, onChanged }: { source: any; feed: any; onChanged: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null); const [asOf, setAsOf] = useState('');
  const [preview, setPreview] = useState<any>(null); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  if (!feed.config) return <div className="alert info" role="note" style={{ marginTop: 12 }}>Defina o mapeamento de colunas antes de enviar arquivos.</div>;
  const send = async (dryRun: boolean) => {
    if (!file) return;
    setBusy(true); setErr('');
    try {
      const r = await api<any>(`/admin/market/sources/${source.id}/feed/uploads`, { method: 'POST', file, query: { filename: file.name, asOf: asOf || undefined, dryRun: dryRun ? 'true' : 'false' } });
      setPreview(r);
      if (!dryRun) { toast('Arquivo recebido: a coleta foi enfileirada', 'success'); setFile(null); onChanged(); }
    } catch (e) { setErr(errMsg(e)); setPreview(null); } finally { setBusy(false); }
  };
  return (
    <div className="col" style={{ gap: 12, marginTop: 12 }}>
      <div className="alert info" role="note">Envie o estoque COMPLETO do parceiro (CSV). Anúncios que somem de coletas completas seguidas deixam de ser considerados observados; isso não significa venda. Cada arquivo é processado uma única vez.</div>
      <div className="form-grid two">
        <Field label="Arquivo CSV"><input className="input" type="file" accept=".csv,text/csv,text/plain" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); setErr(''); }} /></Field>
        <Field label="Data a que o arquivo se refere" hint="Opcional. Arquivos antigos demais são recusados."><input className="input" type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></Field>
      </div>
      <div className="row" style={{ flexWrap: 'wrap' }}>
        <button className="btn" disabled={!file || busy} onClick={() => send(true)}>Validar sem enviar</button>
        <button className="btn btn-primary" disabled={!file || busy} onClick={() => send(false)}>Enviar e coletar</button>
      </div>
      {err && <div className="alert" role="alert">{err}</div>}
      {preview && (
        <section className="card col" style={{ gap: 8 }}>
          <h3>{preview.dryRun ? 'Resultado da validação' : 'Arquivo recebido'}</h3>
          <p className="small">{num(preview.rowsTotal)} linhas · <b>{num(preview.accepted)}</b> aceitas · {num(preview.skipped)} descartadas ({num(preview.duplicates)} repetidas)</p>
          {preview.rejectedExamples.length > 0 && <ul className="xs muted">{preview.rejectedExamples.map((r: any) => <li key={`${r.line}${r.reason}`}>Linha {r.line}: {r.reason}</li>)}</ul>}
          {preview.sample.length > 0 && <ul className="xs">{preview.sample.map((s: any) => <li key={s.externalId}><b>{s.externalId}</b> · {s.brand} {s.model} · {s.manufactureYear}/{s.modelYear} · {num(s.mileage)} km · {(s.priceCents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</li>)}</ul>}
        </section>
      )}
      <h3>Envios recentes</h3>
      {feed.uploads.length === 0 ? <p className="muted small">Nenhum arquivo enviado.</p> : (
        <section className="card flush"><div className="table-wrap"><table className="table">
          <thead><tr><th>Arquivo</th><th>Situação</th><th>Linhas</th><th>Enviado em</th></tr></thead>
          <tbody>{feed.uploads.map((u: any) => (
            <tr key={u.id}><td data-label="Arquivo" className="truncate">{u.filename}</td><td data-label="Situação"><Badge tone={u.status === 'ingested' ? 'green' : u.status === 'failed' ? 'red' : 'gray'}>{UP[u.status] ?? u.status}</Badge>{u.errorMessage && <div className="xs muted">{u.errorMessage}</div>}</td>
              <td data-label="Linhas">{num(u.rowsStaged)} de {num(u.rowsTotal)}</td><td data-label="Enviado em">{dateTime(u.createdAt)}</td></tr>))}</tbody>
        </table></div></section>
      )}
    </div>
  );
}
