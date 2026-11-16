import type { MarketSettings } from './settings.js';

/** Quantil com interpolação linear (mesmo método do percentile_cont do PostgreSQL). `sorted` em ordem crescente. */
export function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos); const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Remove valores extremos pelas cercas de Tukey, só quando a amostra permite. Referência em JS do filtro feito em SQL. */
export function trimOutliers(values: number[], fence: number, minN: number): { kept: number[]; excluded: number } {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length < minN) return { kept: sorted, excluded: 0 };
  const q1 = quantile(sorted, 0.25)!; const q3 = quantile(sorted, 0.75)!;
  const kept = sorted.filter((v) => v >= q1 - fence * (q3 - q1) && v <= q3 + fence * (q3 - q1));
  return { kept, excluded: sorted.length - kept.length };
}

export type ConfidenceLevel = 'high' | 'medium' | 'low' | 'insufficient';
export interface Confidence { level: ConfidenceLevel; score: number; reasons: string[] }

export interface ConfidenceInput {
  n: number; sourceCount: number; lastSeenAt: Date | string | null;
  p25: number | null; p75: number | null; median: number | null;
}

/**
 * Grau de confiabilidade, transparente e determinístico (pontos de 0 a 5):
 *  tamanho da amostra (≥ mínimo: 1; ≥ alto: 2) + 2 ou mais fontes (1) + dados recentes (1) + preços coesos (1).
 *  ≥ 4 alta · ≥ 2 média · senão baixa. Fonte única limita a "média": uma só fonte pode estar enviesada.
 *  Abaixo do mínimo de amostra não há estimativa ("insuficiente").
 */
export function confidenceOf(i: ConfidenceInput, s: MarketSettings, now = new Date()): Confidence {
  if (i.n < s.minSampleForStats) return { level: 'insufficient', score: 0, reasons: [`amostra de ${i.n} anúncio(s); mínimo de ${s.minSampleForStats} para estimar faixa de preço`] };
  const reasons: string[] = [];
  let score = 0;
  if (i.n >= s.minSampleForHighConfidence) { score += 2; reasons.push(`amostra grande (${i.n} anúncios)`); }
  else { score += 1; reasons.push(`amostra pequena (${i.n} anúncios; ${s.minSampleForHighConfidence}+ para pontuar como grande)`); }
  if (i.sourceCount >= 2) { score += 1; reasons.push(`${i.sourceCount} fontes independentes`); } else reasons.push('apenas 1 fonte');
  const ageDays = i.lastSeenAt ? (now.getTime() - new Date(i.lastSeenAt).getTime()) / 86_400_000 : Infinity;
  if (ageDays <= s.freshnessDays) { score += 1; reasons.push(`dados recentes (últimos ${s.freshnessDays} dias)`); } else reasons.push(`dados com mais de ${s.freshnessDays} dias`);
  const dispersion = i.median && i.p25 != null && i.p75 != null ? (i.p75 - i.p25) / i.median : Infinity;
  if (dispersion <= s.maxDispersionForHigh) { score += 1; reasons.push('preços coesos'); } else reasons.push('preços dispersos');
  let level: ConfidenceLevel = score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low';
  if (level === 'high' && i.sourceCount < 2) { level = 'medium'; reasons.push('fonte única limita a confiabilidade a "média"'); }
  return { level, score, reasons };
}

export type PricePosition = 'below_band' | 'within_band' | 'above_band';
/**
 * Posição de um preço em relação à faixa observada (P25–P75). Descreve a posição; não diz que é "barato", "caro" nem fraude.
 * Faixa e preço anunciado não são preço negociado.
 */
export function positionOf(priceCents: number, band: { p25Cents: number; p75Cents: number }): PricePosition {
  return priceCents < band.p25Cents ? 'below_band' : priceCents > band.p75Cents ? 'above_band' : 'within_band';
}

export const pctChange = (from: number, to: number) => (from > 0 ? Math.round(((to - from) / from) * 1000) / 10 : null);
