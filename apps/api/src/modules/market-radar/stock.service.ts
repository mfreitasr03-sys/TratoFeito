import { z } from 'zod';
import { query } from '../../db/pool.js';
import { InternalAdapter } from './sources/internal.js';
import { loadAliases } from './ingestion.service.js';
import { normalizeCandidate } from './normalize.js';
import { segmentStats, type SegmentRow } from './queries.js';
import { buildIndicator, demandByModel, demandView, keyOf, sourceMap } from './radar.service.js';
import { getSettings } from './settings.js';
import { pctChange, positionOf } from './stats.js';

/**
 * Radar do estoque: cruza os veículos PUBLICADOS/RESERVADOS da loja com os indicadores de mercado.
 *  - Compara o preço anunciado da loja com a faixa P25–P75 observada do mesmo modelo e ano-modelo (ou do modelo, se o ano não tem amostra).
 *  - A própria loja NÃO entra na base de comparação (`excludeStoreId`): a referência é "os outros".
 *  - Sem amostra suficiente, diz isso e não compara. Nunca altera preço, nunca chama de "caro/barato" nem de erro.
 *  - Dados da loja só aparecem para a própria loja; o mercado é sempre agregado. Gratuito (Radar geral).
 */
export const stockSchema = z.object({
  category: z.enum(['car', 'motorcycle']).optional(),
  status: z.enum(['published', 'reserved']).optional(),
});
const MAX_MODELS = 200;
const DAY = 86_400_000;

type Position = 'below_band' | 'within_band' | 'above_band' | null;
const hintOf = (pos: Position, days: number | null, staleDays: number): string => {
  if (!pos) return 'Sem amostra suficiente no mercado para comparar este veículo.';
  if (pos === 'above_band') return days != null && days >= staleDays
    ? `Anúncio há ${days} dias com preço acima da faixa observada: vale revisar preço, fotos e descrição.`
    : 'Preço acima da faixa observada: acompanhe o interesse antes de decidir.';
  if (pos === 'below_band') return 'Preço abaixo da faixa observada: confira se o valor reflete versão e estado do veículo.';
  return 'Preço dentro da faixa observada.';
};

export async function stockRadar(storeId: string, q: z.infer<typeof stockSchema>, now = new Date()) {
  const s = await getSettings();
  const sources = await sourceMap(); const aliases = await loadAliases(); const adapter = new InternalAdapter();
  const vehicles = await query<any>(
    `SELECT id, category, brand, model, version, manufacture_year, model_year, mileage, fuel, transmission, state, city, price_cents, status, published_at
       FROM vehicles WHERE store_id = $1 AND status = ANY($2) ${q.category ? 'AND category = $3' : ''} ORDER BY published_at DESC NULLS LAST, id`,
    q.category ? [storeId, q.status ? [q.status] : ['published', 'reserved'], q.category] : [storeId, q.status ? [q.status] : ['published', 'reserved']]);

  // mesma normalização da fonte interna (inclui apelidos) para casar com os anúncios do mercado
  const norm = vehicles.map((v) => { try { return { v, n: normalizeCandidate(adapter.normalize(v), aliases) }; } catch { return { v, n: null }; } }); // dado inválido não derruba a lista: o veículo só aparece sem comparação
  const models = new Map<string, { category: 'car' | 'motorcycle'; brandKey: string; modelKey: string }>();
  for (const { n } of norm) if (n) models.set(keyOf({ category: n.category, brand_key: n.brandKey, model_key: n.modelKey }), { category: n.category as 'car' | 'motorcycle', brandKey: n.brandKey, modelKey: n.modelKey });
  const truncated = models.size > MAX_MODELS;
  const seg = new Map<string, { model?: SegmentRow; years: Map<number, SegmentRow> }>();
  for (const [k, m] of [...models].slice(0, MAX_MODELS)) {
    const f = { ...m, excludeStoreId: storeId };
    const [modelRows, yearRows] = await Promise.all([segmentStats('model', f, s), segmentStats('model_model_year', f, s)]);
    seg.set(k, { model: modelRows[0], years: new Map(yearRows.filter((r) => r.model_year != null).map((r) => [r.model_year as number, r])) });
  }

  // interesse na plataforma pelos veículos DA PRÓPRIA loja (contagens; nenhum comprador é identificado)
  const ids = vehicles.map((v) => v.id);
  const interest = ids.length ? await query<any>(
    `SELECT vehicle_id, count(*) FILTER (WHERE type = 'view') AS views, count(*) FILTER (WHERE type = 'favorite') AS favorites, count(*) FILTER (WHERE type IN ('contact','chat')) AS contacts
       FROM interest_events WHERE vehicle_id = ANY($1) AND created_at >= now() - ($2 || ' days')::interval GROUP BY vehicle_id`, [ids, String(s.trendWindowDays)]) : [];
  const interestBy = new Map(interest.map((r) => [r.vehicle_id as string, { views: Number(r.views), favorites: Number(r.favorites), contacts: Number(r.contacts) }]));

  const items = norm.map(({ v, n }) => {
    const sg = n ? seg.get(keyOf({ category: n.category, brand_key: n.brandKey, model_key: n.modelKey })) : undefined;
    const yearRow = sg?.years.get(v.model_year);
    const pick = yearRow && yearRow.n >= s.minSampleForStats ? { row: yearRow, basis: 'model_year' as const }
      : sg?.model && sg.model.n >= s.minSampleForStats ? { row: sg.model, basis: 'model' as const } : null;
    const ind = pick ? buildIndicator(pick.row, 'BR', s, sources) : null;
    const usable = !!ind?.price && ind.confidence.level !== 'insufficient';
    const price = Number(v.price_cents);
    const position: Position = usable ? positionOf(price, ind!.price!) : null;
    const days = v.published_at ? Math.max(0, Math.floor((now.getTime() - new Date(v.published_at).getTime()) / DAY)) : null;
    return {
      vehicleId: v.id as string, category: v.category as string, brand: v.brand as string, model: v.model as string, version: v.version as string | null,
      manufactureYear: v.manufacture_year as number, modelYear: v.model_year as number, mileage: v.mileage as number, state: v.state as string | null,
      status: v.status as string, priceCents: price, daysPublished: days,
      market: usable ? {
        basis: pick!.basis, position, vsMedianPct: pctChange(ind!.price!.medianCents, price), band: { p25Cents: ind!.price!.p25Cents, p75Cents: ind!.price!.p75Cents, medianCents: ind!.price!.medianCents },
        sample: ind!.sample.n, confidence: ind!.confidence.level, sources: ind!.sources.map((x: any) => x.name), region: 'BR',
        comparedWith: pick!.basis === 'model_year' ? `mesmo modelo e ano-modelo ${v.model_year}` : 'mesmo modelo (todos os anos-modelo)',
      } : null,
      interest: { windowDays: s.trendWindowDays, ...(interestBy.get(v.id) ?? { views: 0, favorites: 0, contacts: 0 }) },
      hint: hintOf(position, days, s.stockStaleDays),
    };
  });

  const count = (p: Position) => items.filter((i) => (i.market?.position ?? null) === p).length;
  const summary = {
    total: items.length, belowBand: count('below_band'), withinBand: count('within_band'), aboveBand: count('above_band'), insufficient: items.filter((i) => !i.market).length,
    stockValueCents: items.reduce((n, i) => n + i.priceCents, 0),
    reviewSuggested: items.filter((i) => i.market?.position === 'above_band' && (i.daysPublished ?? 0) >= s.stockStaleDays).length,
  };

  // modelos com interesse na plataforma (agregado, k-anonimato) que a loja não tem em estoque
  const [marketModels, demand] = await Promise.all([segmentStats('model', { category: q.category, excludeStoreId: storeId }, s), demandByModel(s)]);
  const gaps = marketModels
    .filter((r) => !models.has(keyOf(r)) && r.n >= s.minSampleForStats)
    .map((r) => ({ r, ind: buildIndicator(r, 'BR', s, sources), d: demandView(demand.get(keyOf(r)), r.n, true, s) as any }))
    .filter((x) => x.ind.confidence.level !== 'insufficient' && x.d.available)
    .sort((a, b) => b.d.users - a.d.users)
    .slice(0, 10)
    .map(({ r, ind, d }) => ({
      category: r.category, brand: r.brand, model: r.model, listingsObserved: r.n, medianCents: ind.price?.medianCents ?? null, confidence: ind.confidence.level,
      demand: { users: d.users, previousUsers: d.previousUsers, changePct: d.changePct, windowDays: d.windowDays, label: d.label },
    }));

  return {
    generatedAt: now.toISOString(), scope: { category: q.category ?? null, region: 'BR' }, summary, items, gaps, truncatedModels: truncated,
    settings: { minSampleForStats: s.minSampleForStats, staleDays: s.stockStaleDays, windowDays: s.trendWindowDays },
    notes: [
      'Compara o preço ANUNCIADO do seu estoque com preços anunciados observados em outras fontes e lojas. Não é preço negociado, e versão, quilometragem e estado do veículo podem justificar diferenças.',
      'Seus próprios anúncios não entram na base de comparação.',
      'A comparação é nacional. Sem amostra suficiente, o veículo aparece sem comparação.',
      'Nenhum preço é alterado automaticamente.',
    ],
  };
}
