import { Badge } from './ui';
import { brl, dateShort, num } from '../lib/format';

/** Contrato único de indicador do Radar: todo número vem com fonte, período, região, amostra e confiabilidade. */
export interface IndicatorData {
  region: string; regionLabel: string;
  sample: { n: number; observed: number; excludedOutliers: number; minRequired: number };
  price: { medianCents: number; p25Cents: number; p75Cents: number; minCents: number; maxCents: number } | null;
  sources: { code: string; name: string; kind: string }[];
  period: { from: string; to: string } | null;
  basis: string;
  confidence: { level: 'high' | 'medium' | 'low' | 'insufficient'; score: number; reasons: string[] };
  message?: string;
}
export interface VariationData { available: boolean; reason?: string; pct?: number | null; fromCents?: number; toCents?: number; windowDays: number; relevant?: boolean; baselineDate?: string }
export interface DemandData { available: boolean; reason?: string; label: string; windowDays: number; users?: number; strongUsers?: number | null; previousUsers?: number | null; changePct?: number | null; usersPerListing?: number | null }

const LEVEL = {
  high: { label: 'Confiabilidade alta', tone: 'green' },
  medium: { label: 'Confiabilidade média', tone: '' },
  low: { label: 'Confiabilidade baixa', tone: 'amber' },
  insufficient: { label: 'Amostra insuficiente', tone: 'gray' },
} as const;

export function ConfidenceBadge({ c }: { c: IndicatorData['confidence'] }) {
  const l = LEVEL[c.level];
  return <span title={c.reasons.join(' · ')}><Badge tone={l.tone}>{l.label}</Badge></span>;
}

/** Fonte · período · região · amostra: sempre visíveis junto do número. */
export function IndicatorMeta({ i }: { i: IndicatorData }) {
  return (
    <div className="radar-meta" aria-label="Origem do indicador">
      <ConfidenceBadge c={i.confidence} />
      <span className="xs muted">Fonte: {i.sources.length ? i.sources.map((s) => (s.kind === 'internal' ? 'Trato Feito' : s.name)).join(', ') : '—'}</span>
      <span className="xs muted">Período: {i.period ? `${dateShort(i.period.from)}–${dateShort(i.period.to)}` : '—'}</span>
      <span className="xs muted">Região: {i.regionLabel}</span>
      <span className="xs muted">Amostra: {num(i.sample.observed)} anúncio{i.sample.observed === 1 ? '' : 's'}{i.sample.excludedOutliers ? ` (${i.sample.excludedOutliers} extremo${i.sample.excludedOutliers === 1 ? '' : 's'} fora do cálculo)` : ''}</span>
    </div>
  );
}

/** Faixa observada (P25–P75) com a mediana e, opcionalmente, o preço informado. Sem faixa: explica a amostra insuficiente. */
export function PriceBand({ i, mark }: { i: IndicatorData; mark?: number | null }) {
  if (!i.price) {
    const pct = Math.min(100, Math.round((i.sample.observed / i.sample.minRequired) * 100));
    return (
      <div className="radar-insufficient" role="status">
        <p className="small"><b>Sem estimativa de preço.</b> {i.message ?? 'Não há anúncios suficientes para estimar a faixa de preço.'}</p>
        <div className="bar-track" aria-hidden><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
        <p className="xs muted">{i.sample.observed} de {i.sample.minRequired} anúncios necessários</p>
      </div>
    );
  }
  const p = i.price;
  const lo = Math.min(p.minCents, mark ?? p.minCents); const hi = Math.max(p.maxCents, mark ?? p.maxCents);
  const span = Math.max(1, hi - lo);
  const at = (v: number) => `${Math.max(0, Math.min(100, ((v - lo) / span) * 100))}%`;
  return (
    <div className="radar-band">
      <div className="radar-band-head"><b className="radar-median">{brl(p.medianCents)}</b><span className="xs muted">mediana dos preços anunciados</span></div>
      <div className="radar-track" role="img" aria-label={`Faixa observada de ${brl(p.p25Cents)} a ${brl(p.p75Cents)}, mediana ${brl(p.medianCents)}`}>
        <div className="radar-range" style={{ left: at(p.p25Cents), width: `calc(${at(p.p75Cents)} - ${at(p.p25Cents)})` }} />
        <div className="radar-tick" style={{ left: at(p.medianCents) }} />
        {mark != null && <div className="radar-mark" style={{ left: at(mark) }} title={`Seu preço: ${brl(mark)}`} />}
      </div>
      <div className="radar-scale xs muted"><span>{brl(p.minCents)}</span><span>Faixa: {brl(p.p25Cents)} – {brl(p.p75Cents)}</span><span>{brl(p.maxCents)}</span></div>
    </div>
  );
}

export const plural = (n: number, one: string, many: string) => `${num(n)} ${n === 1 ? one : many}`;

export function Variation({ v }: { v?: VariationData }) {
  if (!v) return null;
  if (!v.available || v.pct == null) return <span className="xs muted" title={v.reason}>Variação ({v.windowDays} dias): indisponível — {v.reason}</span>;
  const up = v.pct > 0;
  return (
    <span className="small" title={`Mediana de ${brl(v.fromCents)} para ${brl(v.toCents)} desde ${dateShort(v.baselineDate)}`}>
      Variação ({v.windowDays} dias): <b className={v.relevant ? (up ? 'radar-up' : 'radar-down') : ''}>{up ? '+' : ''}{v.pct.toLocaleString('pt-BR')}%</b>{v.relevant ? ' · relevante' : ''}
    </span>
  );
}

export function Demand({ d }: { d?: DemandData }) {
  if (!d) return null;
  if (!d.available) return <span className="xs muted" title={d.label}>Interesse na plataforma: {d.reason}.</span>;
  return (
    <span className="small" title={d.label}>
      Interesse na plataforma ({d.windowDays} dias): <b>{num(d.users)}</b> usuários
      {d.changePct != null ? ` (${d.changePct > 0 ? '+' : ''}${d.changePct.toLocaleString('pt-BR')}% vs. período anterior)` : ''}
      {d.usersPerListing != null ? ` · ${d.usersPerListing.toLocaleString('pt-BR')} por anúncio` : ''}
    </span>
  );
}
