import { z } from 'zod';
import { query } from '../../db/pool.js';

/**
 * Parâmetros do Radar. Os valores abaixo são PONTOS DE PARTIDA CONSERVADORES, ainda sem validação comercial/estatística
 * com dados reais: ajuste em /admin/market/settings conforme o volume de fontes autorizadas crescer.
 */
export const SETTING_DEFAULTS = {
  minSampleForStats: 10,          // abaixo disso não se estima faixa de preço
  minSampleForHighConfidence: 30, // n para pontuar "amostra grande"
  privacyMinUsers: 5,             // mínimo de usuários distintos para divulgar qualquer contagem de interesse (k-anonimato)
  freshnessDays: 7,               // dados com última observação dentro disso contam como "recentes"
  trendWindowDays: 7,             // janela de variação de preço e de interesse
  trendToleranceDays: 3,          // tolerância ao procurar o retrato de comparação
  maxDispersionForHigh: 0.35,     // (P75-P25)/mediana máximo para pontuar "preços coesos"
  outlierFence: 1.5,              // cercas de Tukey (multiplicador do intervalo interquartil)
  outlierMinN: 8,                 // só remove valores extremos com amostra a partir daqui
  highlightLimit: 20,
  relevantVariationPct: 3,        // |variação| a partir da qual a mudança é marcada como relevante
} as const;

export type MarketSettings = { -readonly [K in keyof typeof SETTING_DEFAULTS]: number };

export const settingsSchema = z.object({
  minSampleForStats: z.number().int().min(3).max(1000),
  minSampleForHighConfidence: z.number().int().min(3).max(5000),
  privacyMinUsers: z.number().int().min(3).max(100),
  freshnessDays: z.number().int().min(1).max(90),
  trendWindowDays: z.number().int().min(1).max(90),
  trendToleranceDays: z.number().int().min(0).max(14),
  maxDispersionForHigh: z.number().min(0.1).max(2),
  outlierFence: z.number().min(1).max(5),
  outlierMinN: z.number().int().min(4).max(100),
  highlightLimit: z.number().int().min(5).max(100),
  relevantVariationPct: z.number().min(0.5).max(50),
}).partial();

export async function getSettings(): Promise<MarketSettings> {
  const rows = await query<{ key: string; value: unknown }>('SELECT key, value FROM market_settings');
  const out: any = { ...SETTING_DEFAULTS };
  for (const r of rows) if (r.key in SETTING_DEFAULTS && typeof r.value === 'number') out[r.key] = r.value;
  return out;
}
