import { query } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import type { MarketSettings } from './settings.js';

export interface SegmentFilters {
  category?: 'car' | 'motorcycle'; brandKey?: string; modelKey?: string; modelYear?: number; versionKey?: string;
  fuel?: string; transmission?: string; state?: string; mileageMin?: number; mileageMax?: number;
  /** Exclui da base os anúncios internos desta loja (usado ao comparar o estoque dela com o mercado: ela não entra na própria referência). */
  excludeStoreId?: string;
}
export type GroupBy = 'model' | 'model_region' | 'model_year' | 'model_model_year' | 'all';

export interface SegmentRow {
  category: string; brand_key: string; model_key: string; brand: string; model: string; state?: string; model_year?: number;
  n: number; excluded: number; median: number; p25: number; p75: number; min: number; max: number;
  source_ids: string[]; first_seen: Date; last_seen: Date;
}

const GROUP_COLS: Record<GroupBy, string[]> = {
  model: ['category', 'brand_key', 'model_key'],
  model_region: ['category', 'brand_key', 'model_key', 'state'],
  model_year: ['model_year'],
  model_model_year: ['category', 'brand_key', 'model_key', 'model_year'],
  all: [],
};

/**
 * Estatísticas por segmento calculadas ao vivo. Regras aplicadas AQUI, para valerem em toda a API:
 *  - só anúncios atualmente OBSERVADOS (observed_status = 'observed');
 *  - só fontes com termos aprovados E uso agregado permitido (allowed_uses.aggregate);
 *  - um anúncio por grupo de prováveis duplicados (o observado mais recentemente);
 *  - valores extremos removidos por cercas de Tukey quando a amostra permite (o n devolvido já é o amostra usada).
 * Não lê nem devolve nada de loja, vendedor ou comprador.
 */
/** Critérios de elegibilidade (fonte autorizada p/ agregação, anúncio observado) + filtros. Fonte única das regras: toda estatística do Radar parte daqui. */
export function eligibleFilter(f: SegmentFilters): { where: string[]; p: unknown[] } {
  const where: string[] = [`l.observed_status = 'observed'`, `s.terms_status = 'approved'`, `(s.allowed_uses->>'aggregate')::boolean IS TRUE`];
  const p: unknown[] = [];
  const add = (cond: string, v: unknown) => { p.push(v); where.push(cond.replace('?', `$${p.length}`)); };
  if (f.category) add('l.category = ?', f.category);
  if (f.brandKey) add('l.brand_key = ?', f.brandKey);
  if (f.modelKey) add('l.model_key = ?', f.modelKey);
  if (f.modelYear) add('l.model_year = ?', f.modelYear);
  if (f.versionKey) add('l.version_key = ?', f.versionKey);
  if (f.fuel) add('l.fuel = ?', f.fuel);
  if (f.transmission) add('l.transmission = ?', f.transmission);
  if (f.state) add('l.state = ?', f.state);
  if (f.mileageMin != null) add('l.mileage >= ?', f.mileageMin);
  if (f.mileageMax != null) add('l.mileage <= ?', f.mileageMax);
  if (f.excludeStoreId) add('NOT EXISTS (SELECT 1 FROM vehicles xv WHERE xv.id = l.ref_vehicle_id AND xv.store_id = ?)', f.excludeStoreId);
  return { where, p };
}

export interface EligibleListing { price_cents: number; mileage: number; state: string | null; model_year: number; first_seen_at: Date; last_seen_at: Date; source_id: string }
/** Anúncios elegíveis (um por grupo de duplicados), SEM remoção de extremos, para análises que precisam do conjunto (histograma, faixas de km). Sem dado de loja. */
export async function eligibleListings(f: SegmentFilters, limit = 20_000): Promise<EligibleListing[]> {
  const { where, p } = eligibleFilter(f);
  p.push(limit);
  const rows = await query<any>(
    `SELECT DISTINCT ON (COALESCE(l.duplicate_group_id, l.id)) l.price_cents, l.mileage, l.state, l.model_year, l.first_seen_at, l.last_seen_at, l.source_id
       FROM market_listings l JOIN market_sources s ON s.id = l.source_id WHERE ${where.join(' AND ')}
      ORDER BY COALESCE(l.duplicate_group_id, l.id), l.last_seen_at DESC LIMIT $${p.length}`, p);
  return rows.map((r) => ({ ...r, price_cents: Number(r.price_cents), mileage: Number(r.mileage) }));
}

export async function segmentStats(group: GroupBy, f: SegmentFilters, s: MarketSettings, db?: Queryable): Promise<SegmentRow[]> {
  const { where, p } = eligibleFilter(f);
  if (group === 'model_region') where.push('l.state IS NOT NULL');
  p.push(s.outlierMinN, s.outlierFence);
  const minN = `$${p.length - 1}`; const fence = `$${p.length}`;

  const g = GROUP_COLS[group];
  const gList = g.join(', ');
  const groupBy = g.length ? `GROUP BY ${gList}` : '';
  const joinOn = g.length ? `JOIN q USING (${gList})` : 'CROSS JOIN q';
  const selG = g.length ? `${gList},` : '';
  const grpOut = g.length ? `${gList}, q.n0` : 'q.n0';
  const modelCols = group === 'model_year' || group === 'all' ? '' : 'MIN(brand) AS brand, MIN(model) AS model,';

  const sql = `
    WITH elig AS (
      SELECT DISTINCT ON (COALESCE(l.duplicate_group_id, l.id))
             l.source_id, l.category, l.brand_key, l.model_key, l.brand, l.model, l.model_year, l.state, l.price_cents, l.last_seen_at
        FROM market_listings l JOIN market_sources s ON s.id = l.source_id
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(l.duplicate_group_id, l.id), l.last_seen_at DESC
    ), q AS (
      SELECT ${selG} count(*) AS n0,
             percentile_cont(0.25) WITHIN GROUP (ORDER BY price_cents) AS q1,
             percentile_cont(0.75) WITHIN GROUP (ORDER BY price_cents) AS q3
        FROM elig ${groupBy}
    ), kept AS (
      SELECT e.* FROM elig e ${g.length ? `JOIN q USING (${gList})` : 'CROSS JOIN q'}
       WHERE q.n0 < ${minN} OR e.price_cents BETWEEN q.q1 - ${fence} * (q.q3 - q.q1) AND q.q3 + ${fence} * (q.q3 - q.q1)
    )
    SELECT ${selG} ${modelCols}
           count(*) AS n, q.n0 - count(*) AS excluded,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY price_cents) AS median,
           percentile_cont(0.25) WITHIN GROUP (ORDER BY price_cents) AS p25,
           percentile_cont(0.75) WITHIN GROUP (ORDER BY price_cents) AS p75,
           min(price_cents) AS min, max(price_cents) AS max,
           array_agg(DISTINCT source_id) AS source_ids, min(last_seen_at) AS first_seen, max(last_seen_at) AS last_seen
      FROM kept ${joinOn}
     ${groupBy ? `GROUP BY ${grpOut}` : 'GROUP BY q.n0'}
     ORDER BY n DESC`;
  const rows = await query<any>(sql, p, db);
  return rows.map((r) => ({ ...r, n: Number(r.n), excluded: Number(r.excluded), median: Math.round(r.median), p25: Math.round(r.p25), p75: Math.round(r.p75), min: Number(r.min), max: Number(r.max) }));
}
