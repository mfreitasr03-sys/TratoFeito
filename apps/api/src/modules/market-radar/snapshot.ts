import { query, withTransaction } from '../../db/pool.js';
import { logger } from '../../shared/logger.js';
import { segmentStats } from './queries.js';
import { getSettings } from './settings.js';

/**
 * Grava o retrato do dia por modelo ('BR' = todas as regiões com dados) e por UF. Serve APENAS de base para variações:
 * indicadores atuais são calculados ao vivo. Idempotente no dia (reexecutar atualiza). Estatísticas só são gravadas quando
 * a amostra atingia o mínimo na hora; abaixo disso ficam nulas e nunca servem de base de comparação.
 */
export async function snapshotAggregates() {
  const s = await getSettings();
  const [national, regional] = await Promise.all([segmentStats('model', {}, s), segmentStats('model_region', {}, s)]);
  const rows = [...national.map((r) => ({ r, region: 'BR' })), ...regional.map((r) => ({ r, region: r.state! }))];
  await withTransaction(async (db) => {
    for (const { r, region } of rows) {
      const ok = r.n >= s.minSampleForStats;
      await query(
        `INSERT INTO market_aggregates (snapshot_date, category, brand_key, model_key, region, n, excluded_outliers, median_cents, p25_cents, p75_cents, min_cents, max_cents, source_ids)
         VALUES (current_date,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (snapshot_date, category, brand_key, model_key, region) DO UPDATE SET
           n = EXCLUDED.n, excluded_outliers = EXCLUDED.excluded_outliers, median_cents = EXCLUDED.median_cents, p25_cents = EXCLUDED.p25_cents,
           p75_cents = EXCLUDED.p75_cents, min_cents = EXCLUDED.min_cents, max_cents = EXCLUDED.max_cents, source_ids = EXCLUDED.source_ids`,
        [r.category, r.brand_key, r.model_key, region, r.n, r.excluded, ok ? r.median : null, ok ? r.p25 : null, ok ? r.p75 : null, ok ? r.min : null, ok ? r.max : null, r.source_ids], db);
    }
  });
  logger.info({ segments: rows.length }, 'retrato diário de mercado gravado');
  return { segments: rows.length };
}
