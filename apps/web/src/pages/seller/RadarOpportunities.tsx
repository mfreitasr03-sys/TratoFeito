import { useState } from 'react';
import { Icon } from '../../components/Icon';
import { api } from '../../lib/api';
import { Badge, Empty, ErrorBox, Field, Modal, PageLoading, Tabs, errMsg, useFetch, useToast } from '../../components/ui';
import { useSession } from '../../lib/session';
import { ago, brl, dateTime, km, num } from '../../lib/format';
import { ModelPicker, STORE, UFS, type Selected } from './radar-common';

const SELLER_TYPE: Record<string, string> = { dealer: 'Loja', private: 'Particular', unknown: 'Vendedor não informado' };
const LEVEL: Record<string, string> = { high: 'alta', medium: 'média', low: 'baixa' };

export function Opportunities() {
  const [category, setCategory] = useState('');
  const [state, setState] = useState('');
  const d = useFetch<any>('/radar/opportunities', { category: category || undefined, state: state || undefined }, STORE);
  return (
    <>
      <section className="card"><div className="form-grid two">
        <Field label="Categoria"><select className="input" value={category} onChange={(e) => setCategory(e.target.value)}><option value="">Todas</option><option value="car">Carros</option><option value="motorcycle">Motos</option></select></Field>
        <Field label="Estado (UF)"><select className="input" value={state} onChange={(e) => setState(e.target.value)}><option value="">Todas as regiões</option>{UFS.map((u) => <option key={u}>{u}</option>)}</select></Field>
      </div></section>
      {d.error && <ErrorBox msg={d.error} retry={d.reload} />}
      {d.loading && !d.data ? <PageLoading /> : d.data && (
        <>
          <div className="alert info" role="note">{d.data.note}</div>
          {d.data.insufficientData ? (
            <Empty icon="search" title="Sem oportunidades por enquanto" text={d.data.message} />
          ) : (
            <>
              {d.data.message && <p className="muted small">{d.data.message}</p>}
              <section className="col" style={{ gap: 12 }}>
                <div className="card-title"><h3>Abaixo da faixa observada</h3><Badge>{num(d.data.belowBandTotal)}</Badge></div>
                {d.data.belowBand.length === 0 ? <p className="muted small">Nenhum anúncio com preço abaixo da faixa observada neste recorte.</p> : (
                  <div className="radar-grid">
                    {d.data.belowBand.map((o: any) => (
                      <section key={o.listingId} className="card radar-card">
                        <div className="card-title"><h3 className="truncate">{o.vehicle.brand} {o.vehicle.model}</h3><Badge tone="green">{brl(o.priceCents)}</Badge></div>
                        <p className="small muted">{o.vehicle.version ? `${o.vehicle.version} · ` : ''}{o.vehicle.manufactureYear}/{o.vehicle.modelYear} · {km(o.vehicle.mileage)} · {[o.vehicle.city, o.vehicle.state].filter(Boolean).join(' - ') || 'Local não informado'} · {SELLER_TYPE[o.vehicle.sellerType] ?? ''}</p>
                        <div className="radar-lines">
                          <span><b>{o.belowMedianPct != null ? `${Math.abs(o.belowMedianPct).toLocaleString('pt-BR')}% abaixo` : '—'}</b> da mediana anunciada ({brl(o.band.medianCents)})</span>
                          <span className="xs muted">Faixa observada (P25–P75): {brl(o.band.p25Cents)} – {brl(o.band.p75Cents)}</span>
                        </div>
                        {o.caution && <div className="alert" role="alert">{o.caution}</div>}
                        <div className="radar-meta xs muted">
                          <span>Fonte: {o.source.name}</span><span>Visto em {dateTime(o.lastSeenAt)}</span>
                          <span>Amostra: {num(o.segment.sample)} anúncios · confiabilidade {LEVEL[o.segment.confidence] ?? o.segment.confidence}</span><span>Região: {o.segment.region === 'BR' ? 'todas com dados' : o.segment.region}</span>
                        </div>
                      </section>
                    ))}
                  </div>
                )}
              </section>
              <section className="col" style={{ gap: 12 }}>
                <div className="card-title"><h3>Quedas de preço recentes</h3><Badge>{num(d.data.priceDropsTotal)}</Badge></div>
                {d.data.priceDrops.length === 0 ? <p className="muted small">Nenhuma queda relevante nos últimos {d.data.settings.windowDays} dias (a partir de {d.data.settings.relevantVariationPct}%).</p> : (
                  <section className="card flush"><div className="table-wrap"><table className="table">
                    <thead><tr><th>Veículo</th><th>De</th><th>Para</th><th>Variação</th><th>Fonte</th><th>Quando</th></tr></thead>
                    <tbody>{d.data.priceDrops.map((p: any) => (
                      <tr key={p.listingId}>
                        <td data-label="Veículo"><b>{p.vehicle.brand} {p.vehicle.model}</b><div className="xs muted">{p.vehicle.manufactureYear}/{p.vehicle.modelYear} · {km(p.vehicle.mileage)} · {p.vehicle.state ?? '—'}</div></td>
                        <td data-label="De">{brl(p.fromCents)}</td><td data-label="Para">{brl(p.toCents)}</td>
                        <td data-label="Variação"><span className="radar-down">{p.changePct.toLocaleString('pt-BR')}%</span></td>
                        <td data-label="Fonte">{p.source.name}</td><td data-label="Quando">{ago(p.changedAt)}</td>
                      </tr>))}</tbody>
                  </table></div></section>
                )}
                <p className="xs muted">Queda no preço anunciado observada entre coletas; não indica preço de venda nem urgência do vendedor.</p>
              </section>
              {d.data.byRegion.length > 0 && (
                <section className="card col" style={{ gap: 8 }}>
                  <div className="card-title"><h3>Por região</h3></div>
                  <div className="row wrap" style={{ gap: 8 }}>{d.data.byRegion.map((r: any) => <Badge key={r.state}>{r.state}: {num(r.belowBandCount)}</Badge>)}</div>
                  <p className="xs muted">Quantidade de anúncios abaixo da faixa por estado (entre os exibidos acima).</p>
                </section>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}

const TYPE_LABEL: Record<string, string> = {
  price_variation: 'Variação de preço', interest_up: 'Aumento de interesse na plataforma',
  new_opportunities: 'Novos anúncios abaixo da faixa', supply_demand: 'Relação interesse/oferta',
};
const TYPE_HINT: Record<string, string> = {
  price_variation: 'Avisa quando a mediana dos preços anunciados varia a partir do percentual (padrão do Radar se vazio) em relação a ~7 dias atrás. Exige histórico real.',
  interest_up: 'Avisa quando cresce o número de usuários distintos interessados no modelo na plataforma. Só com usuários suficientes (privacidade).',
  new_opportunities: 'Avisa quando surgem anúncios com preço abaixo da faixa observada nas últimas 24 h. O percentual não se aplica.',
  supply_demand: 'Avisa quando muda o interesse por anúncio observado (interesse na plataforma ÷ oferta observada).',
};

export function Alerts() {
  const { store } = useSession();
  const toast = useToast();
  const canManage = (store?.role ?? 'seller') !== 'seller';
  const [view, setView] = useState<'feed' | 'rules'>('feed');
  const alerts = useFetch<any>('/radar/alerts', { limit: 50 }, STORE);
  const rules = useFetch<any>('/radar/alert-rules', undefined, STORE);
  const [form, setForm] = useState<{ open: boolean; sel: Selected | null; type: string; state: string; threshold: string; busy: boolean; err: string }>({ open: false, sel: null, type: 'price_variation', state: '', threshold: '', busy: false, err: '' });
  const [del, setDel] = useState<any>(null);

  const markRead = async (id: string) => { try { await api(`/radar/alerts/${id}/read`, { method: 'POST', store: true }); alerts.reload(); } catch (e) { toast(errMsg(e), 'error'); } };
  const markAll = async () => { try { await api('/radar/alerts/read-all', { method: 'POST', store: true }); alerts.reload(); } catch (e) { toast(errMsg(e), 'error'); } };
  const toggle = async (r: any) => {
    try { await api(`/radar/alert-rules/${r.id}`, { method: 'PATCH', body: { enabled: !r.enabled }, store: true }); rules.reload(); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const remove = async () => {
    try { await api(`/radar/alert-rules/${del.id}`, { method: 'DELETE', store: true }); toast('Regra removida', 'success'); setDel(null); rules.reload(); alerts.reload(); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.sel) { setForm({ ...form, err: 'Escolha marca e modelo' }); return; }
    const t = form.threshold.trim() ? Number(form.threshold.replace(',', '.')) : undefined;
    if (t !== undefined && (!Number.isFinite(t) || t <= 0)) { setForm({ ...form, err: 'Informe um percentual maior que zero' }); return; }
    setForm({ ...form, busy: true, err: '' });
    try {
      await api('/radar/alert-rules', { body: { type: form.type, category: form.sel.category, brandKey: form.sel.brandKey, modelKey: form.sel.modelKey, state: form.state || undefined, thresholdPct: form.type === 'new_opportunities' ? undefined : t }, store: true });
      toast('Regra criada', 'success'); setForm({ open: false, sel: null, type: 'price_variation', state: '', threshold: '', busy: false, err: '' }); rules.reload();
    } catch (er) { setForm((f) => ({ ...f, busy: false, err: errMsg(er) })); }
  };

  return (
    <>
      <div className="alert info" role="note">Alertas são gerados a cada poucas horas a partir de indicadores com amostra suficiente. Sem dados suficientes, nenhum alerta é emitido. Eles não indicam venda, procura de mercado nem fraude.</div>
      <Tabs value={view} onChange={setView} items={[{ id: 'feed', label: `Alertas${alerts.data?.unread ? ` (${alerts.data.unread})` : ''}` }, { id: 'rules', label: 'Regras' }]} />
      {view === 'feed' && (
        <>
          {alerts.error && <ErrorBox msg={alerts.error} retry={alerts.reload} />}
          {alerts.loading && !alerts.data ? <PageLoading /> : alerts.data && (
            <>
              {alerts.data.unread > 0 && <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn btn-ghost btn-sm" onClick={markAll}><Icon name="check" size={16} /> Marcar todos como lidos</button></div>}
              {alerts.data.items.length === 0 ? <Empty icon="bell" title="Nenhum alerta ainda" text="Crie regras na aba Regras para acompanhar modelos do seu interesse." action={canManage ? <button className="btn btn-primary btn-sm" onClick={() => { setView('rules'); setForm((f) => ({ ...f, open: true })); }}>Criar regra</button> : undefined} /> : (
                <div className="col" style={{ gap: 12 }}>
                  {alerts.data.items.map((a: any) => (
                    <section key={a.id} className="card col" style={{ gap: 8 }}>
                      <div className="card-title"><h3>{a.title}</h3>{!a.read && <Badge tone="solid">Novo</Badge>}</div>
                      <p className="small">{a.body}</p>
                      <div className="row wrap xs muted" style={{ gap: 8 }}><Badge tone="gray">{TYPE_LABEL[a.type]}</Badge><span>{dateTime(a.createdAt)}</span></div>
                      {!a.read && <div><button className="btn btn-ghost btn-sm" onClick={() => markRead(a.id)}>Marcar como lido</button></div>}
                    </section>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
      {view === 'rules' && (
        <>
          <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
            <p className="muted small">{canManage ? 'Regras valem para toda a loja.' : 'Somente gerentes e proprietários criam ou alteram regras.'}</p>
            {canManage && <button className="btn btn-primary btn-sm" onClick={() => setForm((f) => ({ ...f, open: true }))}><Icon name="plus" size={16} /> Nova regra</button>}
          </div>
          {rules.error && <ErrorBox msg={rules.error} retry={rules.reload} />}
          {rules.loading && !rules.data ? <PageLoading /> : rules.data && (rules.data.items.length === 0 ? <Empty icon="bell" title="Nenhuma regra" text="Crie uma regra para ser avisado sobre um modelo." /> : (
            <div className="col" style={{ gap: 12 }}>
              {rules.data.items.map((r: any) => (
                <section key={r.id} className="card col" style={{ gap: 8 }}>
                  <div className="card-title"><h3 className="truncate">{r.brand} {r.model}{r.state ? ` · ${r.state}` : ''}</h3><Badge tone={r.enabled ? 'green' : 'gray'}>{r.enabled ? 'Ativa' : 'Pausada'}</Badge></div>
                  <p className="small">{TYPE_LABEL[r.type]}{r.thresholdPct != null ? ` · a partir de ${r.thresholdPct.toLocaleString('pt-BR')}%` : ''}</p>
                  <p className="xs muted">{r.lastEvaluatedAt ? `Última avaliação ${ago(r.lastEvaluatedAt)}` : 'Ainda não avaliada'}</p>
                  {canManage && <div className="row wrap" style={{ gap: 8 }}>
                    <button className="btn btn-sm" onClick={() => toggle(r)}>{r.enabled ? 'Pausar' : 'Ativar'}</button>
                    <button className="btn btn-ghost btn-sm" onClick={() => setDel(r)}><Icon name="trash" size={16} /> Remover</button>
                  </div>}
                </section>
              ))}
            </div>
          ))}
        </>
      )}
      {form.open && (
        <Modal title="Nova regra de alerta" onClose={() => setForm((f) => ({ ...f, open: false, err: '' }))}>
          <form className="col" style={{ gap: 12 }} onSubmit={create}>
            <ModelPicker sel={form.sel} setSel={(s) => setForm((f) => ({ ...f, sel: s }))} />
            <Field label="Tipo de alerta" hint={TYPE_HINT[form.type]}><select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              {Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <div className="form-grid two">
              <Field label="Estado (UF)"><select className="input" value={form.state} onChange={(e) => setForm({ ...form, state: e.target.value })}><option value="">Todas as regiões</option>{UFS.map((u) => <option key={u}>{u}</option>)}</select></Field>
              <Field label="Percentual mínimo (%)" hint="Opcional. Vazio usa o padrão do Radar."><input className="input" inputMode="decimal" disabled={form.type === 'new_opportunities'} value={form.threshold} onChange={(e) => setForm({ ...form, threshold: e.target.value })} /></Field>
            </div>
            {form.err && <div className="alert" role="alert">{form.err}</div>}
            <div className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
              <button type="button" className="btn btn-ghost" onClick={() => setForm((f) => ({ ...f, open: false, err: '' }))}>Cancelar</button>
              <button className="btn btn-primary" disabled={form.busy}>{form.busy ? 'Salvando…' : 'Criar regra'}</button>
            </div>
          </form>
        </Modal>
      )}
      {del && (
        <Modal title="Remover regra" onClose={() => setDel(null)}>
          <p>Remover a regra de <b>{TYPE_LABEL[del.type]}</b> para <b>{del.brand} {del.model}</b>? Os alertas já gerados por ela também serão removidos.</p>
          <div className="row" style={{ gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
            <button className="btn btn-ghost" onClick={() => setDel(null)}>Cancelar</button>
            <button className="btn btn-red" onClick={remove}>Remover</button>
          </div>
        </Modal>
      )}
    </>
  );
}
