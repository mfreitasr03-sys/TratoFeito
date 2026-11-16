import { z } from 'zod';
import { query } from '../../db/pool.js';
import { buildIndicator, sourceMap } from './radar.service.js';
import { segmentStats } from './queries.js';
import { getSettings, type MarketSettings } from './settings.js';
import { pctChange } from './stats.js';

/**
 * Oportunidades do Radar: anúncios de FONTES EXTERNAS autorizadas (uso `display` permitido nos termos), com preço
 * abaixo da faixa observada do próprio segmento (modelo + ano-modelo) ou com queda de preço recente.
 *
 * Regras:
 *  - Só entra quem está pelo menos `opportunityBelowBandPct` abaixo do limite inferior da faixa (P25): sem essa margem, ~25% de qualquer segmento seria "oportunidade".
 *  - "Abaixo da faixa" é uma POSIÇÃO estatística do preço ANUNCIADO. Não é "barato", não é negócio garantido e não é indício de fraude.
 *  - Só há oportunidade com amostra suficiente no segmento (mesma trava dos indicadores). Sem amostra, nada é sugerido.
 *  - Preço muito abaixo do padrão recebe aviso de cautela (pode ser erro de cadastro, condição diferente ou anúncio incompleto).
 *  - Anúncios da própria plataforma (fonte interna) nunca aparecem aqui: eles são de lojas da plataforma, e este módulo não expõe loja alguma.
 *  - Quilometragem, versão e estado de conservação NÃO estão refletidos na faixa: o aviso acompanha todo item.
 */
export const opportunitiesSchema = z.object({
  category: z.enum(['car', 'motorcycle']).optional(),
  state: z.string().trim().length(2).transform((v) => v.toUpperCase()).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const NOTE = 'Compara o preço ANUNCIADO com a faixa de anúncios observados do mesmo modelo e ano-modelo. Não é preço negociado, e quilometragem, versão e estado do veículo não estão refletidos. Confira o veículo antes de qualquer decisão.';

interface Candidate {
  id: string; source_id: string; category: string; brand: string; model: string; version: string | null; model_year: number; manufacture_year: number;
  mileage: number; state: string | null; city: string | null; seller_type: string; price_cents: string; first_seen_at: Date; last_seen_at: Date;
  source_name: string;
}

const CANDIDATE_COLS = `l.id, l.source_id, l.category, l.brand, l.model, l.version, l.model_year, l.manufacture_year, l.mileage, l.state, l.city,
  l.seller_type, l.price_cents, l.first_seen_at, l.last_seen_at, s.name AS source_name`;
const DISPLAY_WHERE = `l.observed_status = 'observed' AND s.terms_status = 'approved' AND s.kind <> 'internal' AND (s.allowed_uses->>'display')::boolean IS TRUE`;

export async function opportunities(q: z.infer<typeof opportunitiesSchema>, settings?: MarketSettings) {
  const s = settings ?? await getSettings();
  const sources = await sourceMap();
  const limit = q.limit ?? s.opportunityLimit;
  const filters = { category: q.category, state: q.state };
  // faixa do segmento (modelo + ano-modelo) na região pedida (ou nacional); só segmentos com amostra suficiente
  const segs = await segmentStats('model_model_year', filters, s);
  const usable = segs
    .map((r) => ({ r, ind: buildIndicator(r, q.state ?? 'BR', s, sources) }))
    .filter((x) => x.ind.confidence.level !== 'insufficient' && x.ind.price);
  const base = {
    scope: { region: q.state ?? 'BR', category: q.category ?? null }, generatedAt: new Date().toISOString(), note: NOTE,
    settings: { minSampleForStats: s.minSampleForStats, windowDays: s.trendWindowDays, relevantVariationPct: s.relevantVariationPct },
  };
  if (!usable.length) {
    return { ...base, belowBand: [], priceDrops: [], byRegion: [], insufficientData: true,
      message: `Nenhum modelo/ano com amostra suficiente (mínimo de ${s.minSampleForStats} anúncios) para apontar oportunidades.` };
  }
  const segJson = JSON.stringify(usable.map(({ r, ind }) => ({
    category: r.category, brand_key: r.brand_key, model_key: r.model_key, model_year: r.model_year,
    p25: ind.price!.p25Cents, p75: ind.price!.p75Cents, median: ind.price!.medianCents, n: r.n, level: ind.confidence.level, score: ind.confidence.score,
  })));

  // Abaixo da faixa: preço < P25 do segmento, com ≥ minSample anúncios (já filtrado em `usable`).
  const below = await query<Candidate & { p25: string; p75: string; median: string; n: string; level: string; score: number }>(
    `WITH seg AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(category text, brand_key text, model_key text, model_year int, p25 bigint, p75 bigint, median bigint, n int, level text, score int))
     SELECT DISTINCT ON (COALESCE(l.duplicate_group_id, l.id)) ${CANDIDATE_COLS}, seg.p25, seg.p75, seg.median, seg.n, seg.level, seg.score
       FROM market_listings l JOIN market_sources s ON s.id = l.source_id
       JOIN seg ON seg.category = l.category AND seg.brand_key = l.brand_key AND seg.model_key = l.model_key AND seg.model_year = l.model_year
      WHERE ${DISPLAY_WHERE} AND l.price_cents < seg.p25 * (1 - $${q.state ? 3 : 2}::numeric / 100) ${q.state ? 'AND l.state = $2' : ''}
      ORDER BY COALESCE(l.duplicate_group_id, l.id), l.last_seen_at DESC`,
    q.state ? [segJson, q.state, s.opportunityBelowBandPct] : [segJson, s.opportunityBelowBandPct]);
  const fence = s.outlierFence;
  const belowBand = below.map((c) => {
    const price = Number(c.price_cents); const p25 = Number(c.p25); const p75 = Number(c.p75); const median = Number(c.median);
    const veryFar = price < p25 - fence * (p75 - p25);
    return {
      listingId: c.id, vehicle: vehicleOf(c), priceCents: price,
      position: 'below_band' as const, band: { p25Cents: p25, p75Cents: p75, medianCents: median },
      belowMedianPct: pctChange(median, price), // negativo = abaixo da mediana
      caution: veryFar ? 'Preço muito abaixo do padrão do segmento: pode indicar erro de cadastro, condição diferente ou anúncio incompleto. Isto não é indício de fraude nem de boa oportunidade confirmada; verifique.' : null,
      segment: { sample: Number(c.n), confidence: c.level, region: q.state ?? 'BR' },
      source: sources.get(c.source_id) ?? { code: '', name: c.source_name, kind: '' },
      firstSeenAt: c.first_seen_at, lastSeenAt: c.last_seen_at,
    };
  }).sort((a, b) => (a.belowMedianPct ?? 0) - (b.belowMedianPct ?? 0));

  // Quedas de preço relevantes na janela (só anúncios elegíveis para exibição e ainda observados).
  const drops = await query<Candidate & { old_price: string; changed_at: Date }>(
    `SELECT DISTINCT ON (l.id) ${CANDIDATE_COLS}, (c.old_value->>'priceCents') AS old_price, c.observed_at AS changed_at
       FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id JOIN market_sources s ON s.id = l.source_id
      WHERE c.type = 'price' AND c.observed_at >= now() - ($1 || ' days')::interval AND ${DISPLAY_WHERE} ${q.category ? 'AND l.category = $2' : ''} ${q.state ? `AND l.state = $${q.category ? 3 : 2}` : ''}
      ORDER BY l.id, c.observed_at DESC`,
    [String(s.trendWindowDays), ...(q.category ? [q.category] : []), ...(q.state ? [q.state] : [])]);
  const priceDrops = drops.map((c) => {
    const from = Number(c.old_price); const to = Number(c.price_cents);
    return { c, from, to, pct: pctChange(from, to) };
  }).filter((x) => x.pct != null && x.pct <= -s.relevantVariationPct)
    .sort((a, b) => (a.pct ?? 0) - (b.pct ?? 0))
    .map((x) => ({
      listingId: x.c.id, vehicle: vehicleOf(x.c), fromCents: x.from, toCents: x.to, changePct: x.pct, changedAt: x.c.changed_at,
      source: sources.get(x.c.source_id) ?? { code: '', name: x.c.source_name, kind: '' },
      note: 'Queda no preço ANUNCIADO observada entre coletas; não indica preço de venda nem urgência do vendedor.',
    }));

  // Por região: contagem de anúncios abaixo da faixa por UF (agregado; usa a mesma lista de candidatos).
  const regionMap = new Map<string, number>();
  for (const b of belowBand) { const st = b.vehicle.state ?? 'N/D'; regionMap.set(st, (regionMap.get(st) ?? 0) + 1); }
  const byRegion = [...regionMap.entries()].map(([state, belowBandCount]) => ({ state, belowBandCount })).sort((a, b) => b.belowBandCount - a.belowBandCount);

  return {
    ...base, belowBand: belowBand.slice(0, limit), belowBandTotal: belowBand.length, priceDrops: priceDrops.slice(0, limit), priceDropsTotal: priceDrops.length, byRegion,
    insufficientData: false,
    ...(belowBand.length || priceDrops.length ? {} : { message: 'Nenhuma oportunidade encontrada nos critérios atuais.' }),
  };
}

function vehicleOf(c: Candidate) {
  return { category: c.category, brand: c.brand, model: c.model, version: c.version, modelYear: c.model_year, manufactureYear: c.manufacture_year,
    mileage: c.mileage, state: c.state, city: c.city, sellerType: c.seller_type };
}

/** Quantas oportunidades "abaixo da faixa" existem para um modelo (usado pelos alertas). Mesmas regras de `opportunities`. */
export async function countBelowBand(category: string, brandKey: string, modelKey: string, state: string | null, s: MarketSettings, sinceHours: number) {
  const segs = await segmentStats('model_model_year', { category: category as 'car' | 'motorcycle', brandKey, modelKey, state: state ?? undefined }, s);
  const sources = await sourceMap();
  const usable = segs.map((r) => ({ r, ind: buildIndicator(r, state ?? 'BR', s, sources) })).filter((x) => x.ind.confidence.level !== 'insufficient' && x.ind.price);
  if (!usable.length) return { count: 0, newCount: 0, minSample: s.minSampleForStats, sufficient: false };
  const segJson = JSON.stringify(usable.map(({ r, ind }) => ({ category: r.category, brand_key: r.brand_key, model_key: r.model_key, model_year: r.model_year, p25: ind.price!.p25Cents })));
  const rows = await query<{ cnt: string; fresh: string }>(
    `WITH seg AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(category text, brand_key text, model_key text, model_year int, p25 bigint)),
          cand AS (SELECT DISTINCT ON (COALESCE(l.duplicate_group_id, l.id)) l.first_seen_at
                     FROM market_listings l JOIN market_sources s ON s.id = l.source_id
                     JOIN seg ON seg.category = l.category AND seg.brand_key = l.brand_key AND seg.model_key = l.model_key AND seg.model_year = l.model_year
                    WHERE ${DISPLAY_WHERE} AND l.price_cents < seg.p25 * (1 - $${state ? 4 : 3}::numeric / 100) ${state ? 'AND l.state = $3' : ''}
                    ORDER BY COALESCE(l.duplicate_group_id, l.id), l.last_seen_at DESC)
     SELECT count(*) AS cnt, count(*) FILTER (WHERE first_seen_at >= now() - ($2 || ' hours')::interval) AS fresh FROM cand`,
    state ? [segJson, String(sinceHours), state, s.opportunityBelowBandPct] : [segJson, String(sinceHours), s.opportunityBelowBandPct]);
  return { count: Number(rows[0].cnt), newCount: Number(rows[0].fresh), minSample: s.minSampleForStats, sufficient: true };
}
