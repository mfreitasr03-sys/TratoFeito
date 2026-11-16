import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { notFound } from '../../shared/errors.js';
import { normalizeKey } from './normalize.js';
import { segmentStats, type SegmentFilters, type SegmentRow } from './queries.js';
import { getSettings, type MarketSettings } from './settings.js';
import { confidenceOf, pctChange, positionOf, type Confidence } from './stats.js';

const BASIS = 'anúncios observados no momento; a última observação de cada anúncio define o período';

export interface SourceInfo { code: string; name: string; kind: string }
export async function sourceMap(): Promise<Map<string, SourceInfo>> {
  const rows = await query<any>('SELECT id, code, name, kind FROM market_sources');
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name, kind: r.kind }]));
}

/**
 * Contrato único de indicador: todo número exibido vem com fonte, período, região, amostra e grau de confiabilidade.
 * Se a amostra for insuficiente, NÃO há faixa de preço: só o volume e a explicação.
 */
export function buildIndicator(row: SegmentRow | undefined, region: string, s: MarketSettings, sources: Map<string, SourceInfo>) {
  const base = { region, regionLabel: region === 'BR' ? 'Todas as regiões com dados' : region };
  if (!row) {
    return { ...base, sample: { n: 0, observed: 0, excludedOutliers: 0, minRequired: s.minSampleForStats }, price: null, sources: [], period: null, basis: BASIS,
      confidence: { level: 'insufficient', score: 0, reasons: ['nenhum anúncio observado para este recorte'] } as Confidence,
      message: 'Nenhum anúncio observado para este recorte.' };
  }
  const confidence = confidenceOf({ n: row.n, sourceCount: row.source_ids.length, lastSeenAt: row.last_seen, p25: row.p25, p75: row.p75, median: row.median }, s);
  const insufficient = confidence.level === 'insufficient';
  return {
    ...base,
    // n = amostra usada nas estatísticas; observed = anúncios observados (inclui os valores extremos excluídos do cálculo)
    sample: { n: row.n, observed: row.n + row.excluded, excludedOutliers: row.excluded, minRequired: s.minSampleForStats },
    price: insufficient ? null : { medianCents: row.median, p25Cents: row.p25, p75Cents: row.p75, minCents: row.min, maxCents: row.max },
    sources: row.source_ids.map((id) => sources.get(id)).filter(Boolean) as SourceInfo[],
    period: { from: row.first_seen, to: row.last_seen },
    basis: BASIS, confidence,
    ...(insufficient ? { message: `Amostra insuficiente: ${row.n} anúncio(s) observado(s); mínimo de ${s.minSampleForStats} para estimar a faixa de preço.` } : {}),
  };
}

type Indicator = ReturnType<typeof buildIndicator>;
export const keyOf = (r: { category: string; brand_key: string; model_key: string }) => `${r.category}|${r.brand_key}|${r.model_key}`;

/** Variação da mediana contra o retrato de ~N dias atrás. Só existe com histórico real e fontes ainda elegíveis. */
export async function variations(rows: { category: string; brand_key: string; model_key: string; median: number | null; ok: boolean }[], region: string, s: MarketSettings) {
  const out = new Map<string, any>();
  if (!rows.length) return out;
  const eligible = new Set((await query<{ id: string }>(`SELECT id FROM market_sources WHERE terms_status = 'approved' AND (allowed_uses->>'aggregate')::boolean IS TRUE`)).map((r) => r.id));
  for (const r of rows) {
    const k = keyOf(r);
    const none = (reason: string) => out.set(k, { available: false, reason, windowDays: s.trendWindowDays });
    if (!r.ok || r.median == null) { none('amostra atual insuficiente'); continue; }
    const base = await one<any>(
      `SELECT snapshot_date, median_cents, n, source_ids FROM market_aggregates
        WHERE category = $1 AND brand_key = $2 AND model_key = $3 AND region = $4 AND median_cents IS NOT NULL
          AND abs(snapshot_date - (current_date - $5::int)) <= $6::int
        ORDER BY abs(snapshot_date - (current_date - $5::int)), snapshot_date DESC LIMIT 1`,
      [r.category, r.brand_key, r.model_key, region, s.trendWindowDays, s.trendToleranceDays]);
    if (!base) { none(`sem histórico de ~${s.trendWindowDays} dias atrás`); continue; }
    if (!(base.source_ids as string[]).every((id) => eligible.has(id))) { none('o histórico inclui fonte que deixou de estar autorizada'); continue; }
    const pct = pctChange(Number(base.median_cents), r.median);
    out.set(k, { available: true, pct, fromCents: Number(base.median_cents), toCents: r.median, baselineDate: base.snapshot_date, baselineSample: base.n, windowDays: s.trendWindowDays,
      relevant: pct != null && Math.abs(pct) >= s.relevantVariationPct, basis: 'mediana de anúncios observados; não é preço negociado' });
  }
  return out;
}

/**
 * Interesse AGREGADO de usuários da plataforma por modelo (interações com anúncios do Trato Feito).
 * É interesse na plataforma, não procura do mercado nem venda. Contagens só aparecem com ≥ privacyMinUsers usuários distintos.
 * Buscas ainda não entram (só interações com anúncios).
 */
export async function demandByModel(s: MarketSettings, state?: string) {
  const rows = await query<any>(
    `SELECT v.category, v.brand, v.model, e.user_id,
            (e.created_at >= now() - ($1 || ' days')::interval) AS is_current,
            bool_or(e.type IN ('favorite','contact','chat','swipe_like')) AS strong
       FROM interest_events e JOIN vehicles v ON v.id = e.vehicle_id
      WHERE e.type IN ('view','favorite','contact','chat','swipe_like','share')
        AND e.created_at >= now() - ($2 || ' days')::interval ${state ? 'AND v.state = $3' : ''}
      GROUP BY v.category, v.brand, v.model, e.user_id, 5`,
    state ? [String(s.trendWindowDays), String(s.trendWindowDays * 2), state] : [String(s.trendWindowDays), String(s.trendWindowDays * 2)]);
  const acc = new Map<string, { cur: Set<string>; curStrong: Set<string>; prev: Set<string> }>();
  for (const r of rows) {
    const k = `${r.category}|${normalizeKey(r.brand)}|${normalizeKey(r.model)}`;
    const a = acc.get(k) ?? { cur: new Set(), curStrong: new Set(), prev: new Set() };
    if (r.is_current) { a.cur.add(r.user_id); if (r.strong) a.curStrong.add(r.user_id); } else a.prev.add(r.user_id);
    acc.set(k, a);
  }
  return acc;
}

export function demandView(a: { cur: Set<string>; curStrong: Set<string>; prev: Set<string> } | undefined, supplyN: number, supplyOk: boolean, s: MarketSettings) {
  const k = s.privacyMinUsers;
  const label = 'Interesse na plataforma (interações de usuários do Trato Feito); não representa a procura do mercado nem vendas.';
  if (!a || a.cur.size < k) return { available: false, reason: `menos de ${k} usuários distintos no período: não divulgado para proteger a privacidade`, windowDays: s.trendWindowDays, label };
  const users = a.cur.size;
  const strong = a.curStrong.size >= k ? a.curStrong.size : null;
  const change = a.prev.size >= k ? pctChange(a.prev.size, users) : null;
  return {
    available: true, windowDays: s.trendWindowDays, label, users, strongUsers: strong, previousUsers: a.prev.size >= k ? a.prev.size : null, changePct: change,
    usersPerListing: supplyOk && supplyN > 0 ? Math.round((users / supplyN) * 100) / 100 : null,
  };
}

export const overviewSchema = z.object({
  category: z.enum(['car', 'motorcycle']).optional(),
  state: z.string().trim().length(2).transform((v) => v.toUpperCase()).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export async function overview(q: z.infer<typeof overviewSchema>) {
  const s = await getSettings();
  const sources = await sourceMap();
  const region = q.state ?? 'BR';
  const filters: SegmentFilters = { category: q.category, state: q.state };
  const [models, total, demand] = await Promise.all([segmentStats('model', filters, s), segmentStats('all', filters, s), demandByModel(s, q.state)]);
  const limit = q.limit ?? s.highlightLimit;
  const top = [...models].sort((a, b) => (b.n + b.excluded) - (a.n + a.excluded)).slice(0, limit);
  const vars = await variations(top.map((r) => ({ category: r.category, brand_key: r.brand_key, model_key: r.model_key, median: r.median, ok: r.n >= s.minSampleForStats })), region, s);
  const highlights = top.map((r) => {
    const indicator = buildIndicator(r, region, s, sources);
    const ok = indicator.confidence.level !== 'insufficient';
    return {
      category: r.category, brand: r.brand, model: r.model, brandKey: r.brand_key, modelKey: r.model_key,
      indicator, variation: vars.get(keyOf(r)), demand: demandView(demand.get(keyOf(r)), r.n, ok, s),
    };
  });
  const t = total[0];
  return {
    scope: { region, category: q.category ?? null },
    generatedAt: new Date().toISOString(),
    totals: { listingsObserved: t ? t.n + t.excluded : 0, models: models.length, sources: t ? t.source_ids.map((id) => sources.get(id)).filter(Boolean) : [], lastObservedAt: t?.last_seen ?? null },
    highlights,
    // true quando nenhum modelo tem amostra mínima: a tela explica em vez de mostrar conclusões artificiais
    insufficientData: !highlights.some((h) => h.indicator.confidence.level !== 'insufficient'),
    settings: { minSampleForStats: s.minSampleForStats, privacyMinUsers: s.privacyMinUsers, trendWindowDays: s.trendWindowDays },
  };
}

export async function catalog(category?: 'car' | 'motorcycle') {
  const s = await getSettings();
  const rows = await segmentStats('model', { category }, s);
  const brands = new Map<string, { brand: string; brandKey: string; category: string; models: { model: string; modelKey: string; listings: number }[] }>();
  for (const r of rows) {
    const k = `${r.category}|${r.brand_key}`;
    const b = brands.get(k) ?? { brand: r.brand, brandKey: r.brand_key, category: r.category, models: [] };
    b.models.push({ model: r.model, modelKey: r.model_key, listings: r.n + r.excluded });
    brands.set(k, b);
  }
  return { brands: [...brands.values()].sort((a, b) => a.brand.localeCompare(b.brand, 'pt-BR')) };
}

export const compareSchema = z.object({
  category: z.enum(['car', 'motorcycle']),
  brandKey: z.string().trim().min(1).max(80).transform(normalizeKey),
  modelKey: z.string().trim().min(1).max(120).transform(normalizeKey),
  modelYear: z.coerce.number().int().min(1950).max(2100).optional(),
  versionKey: z.string().trim().max(160).transform(normalizeKey).optional(),
  fuel: z.enum(['gasoline', 'ethanol', 'flex', 'diesel', 'electric', 'hybrid']).optional(),
  transmission: z.enum(['manual', 'automatic', 'cvt', 'automated']).optional(),
  state: z.string().trim().length(2).transform((v) => v.toUpperCase()).optional(),
  mileageMin: z.coerce.number().int().min(0).optional(),
  mileageMax: z.coerce.number().int().min(0).optional(),
  price: z.coerce.number().int().positive().optional(), // preço (em centavos) a posicionar na faixa
});

export async function compare(q: z.infer<typeof compareSchema>) {
  const s = await getSettings();
  const sources = await sourceMap();
  const { price, ...filters } = q;
  const region = q.state ?? 'BR';
  const exists = await one('SELECT 1 FROM vehicle_catalog WHERE category = $1 AND brand_key = $2 AND model_key = $3', [q.category, q.brandKey, q.modelKey]);
  if (!exists) throw notFound('Modelo não encontrado no catálogo do Radar');
  const [overall, byYear, modelRow, demand] = await Promise.all([
    segmentStats('all', filters, s),
    segmentStats('model_year', { ...filters, modelYear: undefined }, s),
    segmentStats('model', { category: q.category, brandKey: q.brandKey, modelKey: q.modelKey, state: q.state }, s),
    demandByModel(s, q.state),
  ]);
  const indicator = buildIndicator(overall[0], region, s, sources);
  const ok = indicator.confidence.level !== 'insufficient';
  const vars = await variations([{ category: q.category, brand_key: q.brandKey, model_key: q.modelKey, median: modelRow[0]?.median ?? null, ok: (modelRow[0]?.n ?? 0) >= s.minSampleForStats }], region, s);
  const cat = await one<any>('SELECT brand, model FROM vehicle_catalog WHERE category = $1 AND brand_key = $2 AND model_key = $3', [q.category, q.brandKey, q.modelKey]);
  return {
    vehicle: { category: q.category, brand: cat.brand, model: cat.model, brandKey: q.brandKey, modelKey: q.modelKey },
    filters: { modelYear: q.modelYear ?? null, versionKey: q.versionKey ?? null, fuel: q.fuel ?? null, transmission: q.transmission ?? null, state: q.state ?? null, mileageMin: q.mileageMin ?? null, mileageMax: q.mileageMax ?? null },
    indicator,
    byModelYear: byYear.sort((a, b) => (b.model_year ?? 0) - (a.model_year ?? 0)).map((r) => ({ modelYear: r.model_year, indicator: buildIndicator(r, region, s, sources) })),
    position: ok && price ? { priceCents: price, position: positionOf(price, indicator.price!), bandCents: { p25: indicator.price!.p25Cents, p75: indicator.price!.p75Cents }, note: 'Compara o preço informado com a faixa de preços ANUNCIADOS; não é preço negociado, e diferenças de versão, quilometragem e estado do veículo não estão refletidas.' } : null,
    variation: vars.get(`${q.category}|${q.brandKey}|${q.modelKey}`),
    demand: demandView(demand.get(`${q.category}|${q.brandKey}|${q.modelKey}`), modelRow[0]?.n ?? 0, (modelRow[0]?.n ?? 0) >= s.minSampleForStats, s),
  };
}

export const regionsSchema = z.object({
  category: z.enum(['car', 'motorcycle']),
  brandKey: z.string().trim().min(1).transform(normalizeKey),
  modelKey: z.string().trim().min(1).transform(normalizeKey),
});

export async function regions(q: z.infer<typeof regionsSchema>) {
  const s = await getSettings();
  const sources = await sourceMap();
  const rows = await segmentStats('model_region', q, s);
  const national = (await segmentStats('model', q, s))[0];
  const out = [];
  for (const r of rows) {
    const v = await variations([{ category: r.category, brand_key: r.brand_key, model_key: r.model_key, median: r.median, ok: r.n >= s.minSampleForStats }], r.state!, s);
    out.push({ state: r.state, indicator: buildIndicator(r, r.state!, s, sources), variation: v.get(keyOf(r)) });
  }
  return { vehicle: { category: q.category, brandKey: q.brandKey, modelKey: q.modelKey }, national: buildIndicator(national, 'BR', s, sources), regions: out };
}
