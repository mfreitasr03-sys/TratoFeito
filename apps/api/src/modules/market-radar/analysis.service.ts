import crypto from 'node:crypto';
import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { withCredits } from '../credits/credits.service.js';
import { audit } from '../../shared/audit.js';
import { HttpError, notFound } from '../../shared/errors.js';
import { normalizeKey } from './normalize.js';
import { countBelowBand } from './opportunities.service.js';
import { eligibleListings, segmentStats, type SegmentFilters } from './queries.js';
import { buildIndicator, demandByModel, demandView, keyOf, sourceMap, variations } from './radar.service.js';
import { getSettings, type MarketSettings } from './settings.js';
import { quantile, trimOutliers } from './stats.js';

/**
 * Análise aprofundada de UM modelo (opcionalmente numa UF e/ou ano-modelo). É um retrato salvo do mercado no momento do pedido:
 * reabrir NÃO cobra de novo e não muda os números. Consome `radar.deep_analysis`, mas só quando há amostra suficiente (sem resultado, sem cobrança).
 *
 * Mesmas regras do Radar: preço anunciado ≠ negociado; permanência observada ≠ tempo de venda; sem amostra, sem conclusão.
 * Tudo é agregado: não contém loja, vendedor, comprador nem identificadores de anúncio.
 */
export const analysisSchema = z.object({
  category: z.enum(['car', 'motorcycle']),
  brandKey: z.string().trim().min(1).max(80).transform(normalizeKey),
  modelKey: z.string().trim().min(1).max(120).transform(normalizeKey),
  state: z.string().trim().length(2).transform((v) => v.toUpperCase()).optional(),
  modelYear: z.number().int().min(1950).max(2100).optional(),
});
export type AnalysisInput = z.infer<typeof analysisSchema>;
export const idempotencyKeySchema = z.string().trim().min(8).max(120);
const SCHEMA_VERSION = 1;
const MILEAGE_BANDS = [[0, 20_000], [20_000, 50_000], [50_000, 80_000], [80_000, 120_000], [120_000, null]] as const;
const DAY = 86_400_000;

const brl = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });

/** Núcleo puro: monta o resultado a partir de dados já lidos (testável sem banco). */
export function histogram(prices: number[], bins = 8) {
  if (prices.length < 2) return [];
  const sorted = [...prices].sort((a, b) => a - b); const min = sorted[0]; const max = sorted[sorted.length - 1];
  if (min === max) return [{ fromCents: min, toCents: max, count: sorted.length }];
  const w = (max - min) / bins;
  const out = Array.from({ length: bins }, (_, i) => ({ fromCents: Math.round(min + i * w), toCents: Math.round(min + (i + 1) * w), count: 0 }));
  for (const p of sorted) out[Math.min(bins - 1, Math.floor((p - min) / w))].count++;
  return out;
}

export async function buildAnalysis(input: AnalysisInput, s: MarketSettings, now = new Date()) {
  const sources = await sourceMap();
  const base: SegmentFilters = { category: input.category, brandKey: input.brandKey, modelKey: input.modelKey, state: input.state, modelYear: input.modelYear };
  const region = input.state ?? 'BR';
  const [head] = await segmentStats('model', base, s);
  const headline = buildIndicator(head, region, s, sources);
  const sufficient = !!head && head.n >= s.minSampleForStats;

  const modelOnly: SegmentFilters = { category: input.category, brandKey: input.brandKey, modelKey: input.modelKey, state: input.state };
  const years = (await segmentStats('model_year', modelOnly, s)).filter((r) => r.model_year != null).sort((a, b) => (b.model_year ?? 0) - (a.model_year ?? 0)).slice(0, 12);
  const regions = (await segmentStats('model_region', { ...base, state: undefined }, s)).slice(0, 12);
  const rows = await eligibleListings(base);
  const trimmed = trimOutliers(rows.map((r) => r.price_cents), s.outlierFence, s.outlierMinN);
  const lo = trimmed.kept.length ? Math.min(...trimmed.kept) : 0; const hi = trimmed.kept.length ? Math.max(...trimmed.kept) : 0;
  const usable = rows.filter((r) => r.price_cents >= lo && r.price_cents <= hi);

  const byMileage = MILEAGE_BANDS.map(([from, to]) => {
    const inBand = usable.filter((r) => r.mileage >= from && (to == null || r.mileage < to)).map((r) => r.price_cents).sort((a, b) => a - b);
    const ok = inBand.length >= s.minSampleForStats;
    return { fromKm: from, toKm: to, n: inBand.length, medianCents: ok ? Math.round(quantile(inBand, 0.5)!) : null, sufficient: ok };
  });

  const ages = usable.map((r) => (now.getTime() - new Date(r.first_seen_at).getTime()) / DAY).sort((a, b) => a - b);
  const permanence = sufficient ? {
    newListings7d: usable.filter((r) => now.getTime() - new Date(r.first_seen_at).getTime() <= 7 * DAY).length, observedListings: usable.length,
    medianDaysObserved: Math.round(quantile(ages, 0.5)! * 10) / 10,
    note: 'Há quantos dias os anúncios atuais vêm sendo observados. Não é tempo de venda: um anúncio pode ter sido observado só recentemente ou ser reaproveitado pelo anunciante.',
  } : null;

  // evolução da mediana (retratos diários reais; sem histórico, nada é inventado)
  const hist = await query<any>(
    `SELECT snapshot_date::text AS d, median_cents, n FROM market_aggregates
      WHERE category = $1 AND brand_key = $2 AND model_key = $3 AND region = $4 AND median_cents IS NOT NULL AND n >= $5 AND snapshot_date >= current_date - 90
      ORDER BY snapshot_date`, [input.category, input.brandKey, input.modelKey, region, s.minSampleForStats]);
  const trend = hist.length >= 2
    ? { available: true as const, points: hist.map((h) => ({ date: h.d, medianCents: Number(h.median_cents), n: Number(h.n) })) }
    : { available: false as const, reason: 'Histórico diário insuficiente (menos de 2 retratos com amostra suficiente nos últimos 90 dias).' };

  const keyRow = { category: input.category, brand_key: input.brandKey, model_key: input.modelKey };
  const variation = sufficient ? (await variations([{ ...keyRow, median: head.median, ok: true }], region, s)).get(keyOf(keyRow)) ?? { available: false, reason: 'Sem histórico' } : { available: false, reason: 'Amostra insuficiente' };
  const demand = demandView((await demandByModel(s, input.state)).get(keyOf(keyRow)), head?.n ?? 0, sufficient, s);
  const below = sufficient ? await countBelowBand(input.category, input.brandKey, input.modelKey, input.state ?? null, s, 24) : null;

  const findings: string[] = [];
  const limitations: string[] = ['Preços são ANUNCIADOS, não negociados. Quilometragem, versão e estado do veículo influenciam o valor e só estão refletidos nas quebras abaixo quando a amostra permite.',
    'Anúncios que deixam de ser observados não indicam venda.'];
  if (sufficient && headline.price) {
    findings.push(`Mediana anunciada ${brl(headline.price.medianCents)}, faixa observada (P25–P75) ${brl(headline.price.p25Cents)} a ${brl(headline.price.p75Cents)}, com ${head.n} anúncios${trimmed.excluded ? ` (${trimmed.excluded} valores extremos excluídos)` : ''}.`);
    if ((variation as any).available) findings.push(`Variação da mediana: ${(variation as any).pct > 0 ? '+' : ''}${String((variation as any).pct).replace('.', ',')}% em ${(variation as any).windowDays} dias.`);
    if ((demand as any).available) findings.push(`Interesse na plataforma: ${(demand as any).users} usuários distintos nos últimos ${(demand as any).windowDays} dias${(demand as any).changePct != null ? ` (${(demand as any).changePct > 0 ? '+' : ''}${String((demand as any).changePct).replace('.', ',')}% vs. período anterior)` : ''}.`);
    if (below?.sufficient && below.count > 0) findings.push(`${below.count} anúncios de fontes externas estão abaixo da faixa observada deste modelo (preço anunciado).`);
    if (headline.confidence.level === 'low' || sources.size < 1) limitations.push('Confiabilidade baixa: trate os números como indicativos.');
    if (headline.sources.length === 1) limitations.push('Resultado baseado em uma única fonte; a confiabilidade fica limitada a "média".');
  }
  if (!(variation as any).available) limitations.push(`Variação de preço indisponível: ${(variation as any).reason}.`);
  if (!trend.available) limitations.push(trend.reason);
  if (!(demand as any).available) limitations.push(`Interesse na plataforma indisponível: ${(demand as any).reason}.`);

  return {
    schemaVersion: SCHEMA_VERSION, generatedAt: now.toISOString(),
    scope: { category: input.category, brand: head?.brand ?? input.brandKey, model: head?.model ?? input.modelKey, region, modelYear: input.modelYear ?? null },
    headline, findings, limitations,
    distribution: sufficient ? { bins: histogram(usable.map((r) => r.price_cents).filter((p) => p >= lo && p <= hi)), basis: 'Preços anunciados após exclusão de valores extremos' } : null,
    byModelYear: years.map((r) => ({ modelYear: r.model_year, ...buildIndicator(r, region, s, sources) })),
    byRegion: input.state ? [] : regions.map((r) => ({ state: r.state, ...buildIndicator(r, r.state ?? 'BR', s, sources) })),
    byMileage, permanence, trend, variation, demand,
    opportunities: below ? { belowBandCount: below.count, newLast24h: below.newCount } : null,
  };
}

const rowOut = (r: any, withResult: boolean) => ({
  id: r.id, params: r.params, createdAt: r.created_at, title: `${r.result?.scope?.brand ?? ''} ${r.result?.scope?.model ?? ''}`.trim(),
  region: r.result?.scope?.region, creditEntryId: r.credit_entry_id, ...(withResult ? { result: r.result } : {}),
});

export async function createAnalysis(storeId: string, userId: string, input: AnalysisInput, idemKey?: string) {
  const key = idemKey ?? `auto-${crypto.randomUUID()}`;
  const prev = await one<any>('SELECT * FROM market_analyses WHERE store_id = $1 AND idempotency_key = $2', [storeId, key]);
  if (prev) return { ...rowOut(prev, true), credits: { charged: 0, replayed: true }, replayed: true };
  const s = await getSettings();
  const [head] = await segmentStats('model', { category: input.category, brandKey: input.brandKey, modelKey: input.modelKey, state: input.state, modelYear: input.modelYear }, s);
  const n = head?.n ?? 0;
  if (n < s.minSampleForStats) // sem amostra não há análise nem cobrança
    throw new HttpError(422, `Amostra insuficiente para analisar este recorte (${n} de ${s.minSampleForStats} anúncios necessários). Nenhum crédito foi usado.`, 'insufficient_data', { n, minRequired: s.minSampleForStats });
  const out = await withCredits(storeId, userId, 'radar.deep_analysis', async (c) => {
    const result = await buildAnalysis(input, s);
    const row = await one<any>(
      `INSERT INTO market_analyses (store_id, created_by, params, result, credit_entry_id, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (store_id, idempotency_key) DO NOTHING RETURNING *`, [storeId, userId, JSON.stringify(input), JSON.stringify(result), c.entryId, key]);
    const saved = row ?? await one<any>('SELECT * FROM market_analyses WHERE store_id = $1 AND idempotency_key = $2', [storeId, key]);
    return { saved, credits: { mode: c.mode, charged: c.charged, wouldCost: c.wouldCost, balance: c.balance, replayed: c.replayed } };
  }, { idempotencyKey: `analysis:${key}`, metadata: { kind: 'deep_analysis', brandKey: input.brandKey, modelKey: input.modelKey } });
  await audit({ actorId: userId, storeId, action: 'market.analysis_created', entityType: 'market_analysis', entityId: out.saved.id, data: { model: `${input.brandKey} ${input.modelKey}`, state: input.state ?? null, charged: out.credits.charged } });
  return { ...rowOut(out.saved, true), credits: out.credits, replayed: false };
}

export async function listAnalyses(storeId: string) {
  const rows = await query<any>('SELECT id, params, result, credit_entry_id, created_at FROM market_analyses WHERE store_id = $1 ORDER BY created_at DESC LIMIT 50', [storeId]);
  return { items: rows.map((r) => rowOut(r, false)) };
}
export async function getAnalysis(storeId: string, id: string) {
  const row = await one<any>('SELECT * FROM market_analyses WHERE id = $1 AND store_id = $2', [id, storeId]).catch(() => null);
  if (!row) throw notFound('Análise não encontrada');
  return rowOut(row, true);
}

// ------------------------------------------------------------------ exportação CSV

const cell = (v: unknown): string => {
  if (v == null) return '';
  let t = String(v);
  if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+([.,]\d+)?$/.test(t)) t = `'${t}`; // evita injeção de fórmula em planilhas
  return /[;"\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const money = (c: number | null | undefined) => (c == null ? '' : (c / 100).toFixed(2).replace('.', ','));
const line = (...v: unknown[]) => v.map(cell).join(';');

export function analysisCsv(a: { createdAt: Date | string; result: any }): string {
  const r = a.result; const h = r.headline; const L: string[] = [];
  L.push(line('Radar de Mercado - Análise aprofundada'));
  L.push(line('Modelo', `${r.scope.brand} ${r.scope.model}`), line('Região', h.regionLabel), line('Ano-modelo', r.scope.modelYear ?? 'todos'), line('Gerada em', r.generatedAt));
  L.push(line('Fontes', (h.sources ?? []).map((s: any) => s.name).join(' | ')), line('Período dos dados', h.period ? `${h.period.from} a ${h.period.to}` : ''));
  L.push(line('Confiabilidade', h.confidence?.level), line('Amostra (anúncios)', h.sample?.n), line('Valores extremos excluídos', h.sample?.excludedOutliers), '');
  L.push(line('Faixa observada (R$, preço anunciado)'), line('Mediana', 'P25', 'P75', 'Mínimo', 'Máximo'));
  L.push(h.price ? line(money(h.price.medianCents), money(h.price.p25Cents), money(h.price.p75Cents), money(h.price.minCents), money(h.price.maxCents)) : line('Amostra insuficiente'), '');
  L.push(line('Por ano-modelo'), line('Ano-modelo', 'Anúncios', 'Mediana (R$)', 'P25 (R$)', 'P75 (R$)', 'Confiabilidade'));
  for (const y of r.byModelYear) L.push(line(y.modelYear, y.sample.n, money(y.price?.medianCents), money(y.price?.p25Cents), money(y.price?.p75Cents), y.confidence.level));
  L.push('', line('Por região'), line('UF', 'Anúncios', 'Mediana (R$)', 'P25 (R$)', 'P75 (R$)', 'Confiabilidade'));
  for (const g of r.byRegion) L.push(line(g.state, g.sample.n, money(g.price?.medianCents), money(g.price?.p25Cents), money(g.price?.p75Cents), g.confidence.level));
  L.push('', line('Por quilometragem'), line('De (km)', 'Até (km)', 'Anúncios', 'Mediana (R$)'));
  for (const m of r.byMileage) L.push(line(m.fromKm, m.toKm ?? 'sem limite', m.n, m.sufficient ? money(m.medianCents) : 'amostra insuficiente'));
  if (r.trend?.available) { L.push('', line('Evolução da mediana'), line('Data', 'Mediana (R$)', 'Anúncios')); for (const p of r.trend.points) L.push(line(p.date, money(p.medianCents), p.n)); }
  L.push('', line('Conclusões'), ...r.findings.map((f: string) => line(f)), '', line('Limitações'), ...r.limitations.map((f: string) => line(f)));
  return '﻿' + L.join('\r\n') + '\r\n';
}

/** Exporta em CSV. Cobra `radar.export` UMA vez por análise/formato (baixar de novo é grátis). */
export async function exportAnalysis(storeId: string, userId: string, id: string) {
  const a = await getAnalysis(storeId, id);
  const csv = await withCredits(storeId, userId, 'radar.export', async () => analysisCsv({ createdAt: a.createdAt, result: (a as any).result }),
    { idempotencyKey: `export:${id}:csv`, metadata: { kind: 'analysis_csv', analysisId: id } });
  await audit({ actorId: userId, storeId, action: 'market.analysis_exported', entityType: 'market_analysis', entityId: id, data: { format: 'csv' } });
  const slug = `${a.title}`.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'analise';
  return { csv, filename: `radar-${slug}-${new Date(a.createdAt).toISOString().slice(0, 10)}.csv` };
}
