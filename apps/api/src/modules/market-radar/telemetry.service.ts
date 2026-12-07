import { one, query } from '../../db/pool.js';
import type { RunMetricsRequest } from '../../shared/ingest-port.js';
import { logger } from '../../shared/logger.js';
import { RUN_METRICS_INSERT_SQL, runMetricsParams } from '../../worker/bodies/run-metrics.js';
import { getSettings } from './settings.js';
import { getAdapterFor } from './sources/registry.js';
import { BUCKET_COUNT, BUCKET_EDGES_HOURS, SCHEME_VERSION, bucketLabel, type RunCoverage, type RunProbe } from './telemetry.js';

/**
 * Telemetria do Radar (S0), camada de banco. EXCLUSIVAMENTE observacional:
 *  - nada aqui altera anúncios, elegibilidade, indicadores, oportunidades, alertas, análises, estoque ou confiança;
 *  - nenhuma consulta de produção lê as tabelas market_run_metrics / market_freshness_snapshots;
 *  - ausência de um anúncio NUNCA é tratada como venda: aqui só se mede idade desde a última observação e recorrência.
 */

/* --------------------------- métricas por execução --------------------------- */

export interface RunMetricsInput {
  runId: string; coverage: RunCoverage; probe: RunProbe; pages: number | null; intervalSeconds: number | null; succeeded: boolean;
}

/**
 * Grava as métricas de UMA execução, fora de qualquer transação da ingestão. NUNCA lança: falha vira log e a coleta segue válida.
 * Idempotente por run_id (a primeira gravação vence). Devolve se gravou.
 * PR 4, H6: o SQL e os parâmetros são os do corpo compartilhado (`worker/bodies/run-metrics.ts`), o mesmo que a
 * unidade `run_metrics` do caminho J executa com o fence do job; aqui, em autocommit pelo `db/pool.ts` (usado pelos
 * testes da telemetria e fora do caminho J).
 */
export async function saveRunMetrics(i: RunMetricsInput): Promise<boolean> {
  try {
    const p = i.probe;
    const v: RunMetricsRequest = { runId: i.runId, coverage: i.coverage, observedBefore: p.observedBefore, matched: p.matched, reappeared: p.reappeared,
      created: p.created, duplicates: p.duplicates, gapBuckets: JSON.stringify(p.gapBuckets()), pages: i.pages, intervalSeconds: i.intervalSeconds,
      finishedCleanly: i.succeeded && !p.degraded, schemeVersion: SCHEME_VERSION };
    const rows = await query(RUN_METRICS_INSERT_SQL, runMetricsParams(v));
    return rows.length > 0;
  } catch (e) {
    logger.warn({ runId: i.runId, err: (e as Error).message.slice(0, 300) }, 'telemetria: falha ao gravar métricas da coleta (a coleta não foi afetada)');
    return false;
  }
}

/* --------------------------- frescor por fonte (leitura) --------------------------- */

export interface SourceFreshness {
  sourceId: string; enabled: boolean; termsStatus: string;
  stored: number; observed: number; observedWithoutTimestamp: number; observedFutureTimestamp: number;
  within: number; outside: number;
  /** 16 contagens (escala log2 em horas) ou null quando não há observados com timestamp válido. */
  ageBuckets: number[] | null;
  ageHours: { p25: number | null; p50: number | null; p75: number | null; p90: number | null; p95: number | null; max: number | null };
}

/**
 * Idade = now() - last_seen_at = tempo desde a ÚLTIMA OBSERVAÇÃO PELO SISTEMA (tempo de processamento). Não é data de publicação
 * nem de atualização do anúncio. Percentis e faixas usam só anúncios OBSERVADOS com timestamp válido (não futuro). Fontes sem
 * anúncios aparecem com zeros e valores nulos, nunca preenchidos. Uma única varredura da tabela; somente leitura.
 */
export async function computeFreshness(freshnessDays: number, sourceId?: string): Promise<SourceFreshness[]> {
  const bucketCols = Array.from({ length: BUCKET_COUNT }, (_, k) => `count(*) FILTER (WHERE observed AND age_h >= 0 AND bucket = ${k})::int AS b${k}`).join(',\n             ');
  const bucketOut = Array.from({ length: BUCKET_COUNT }, (_, k) => `COALESCE(a.b${k}, 0) AS b${k}`).join(', ');
  // Agrega os anúncios POR FONTE antes de juntar com market_sources (a junção antes da agregação obrigava a ordenar a tabela inteira em disco).
  // Medido na mesma base de 80 mil anúncios: ~1030 ms → ~290 ms, com contagens e faixas idênticas.
  const sql = `
    WITH l AS MATERIALIZED (
      SELECT source_id, (observed_status = 'observed') AS observed,
             CASE WHEN last_seen_at IS NULL THEN NULL ELSE extract(epoch FROM (now() - last_seen_at)) / 3600.0 END AS age_h,
             width_bucket(extract(epoch FROM (now() - last_seen_at)) / 3600.0, $2::float8[]) AS bucket
        FROM market_listings
       WHERE ($3::uuid IS NULL OR source_id = $3::uuid)
    ), agg AS (
      SELECT source_id,
             count(*)::int AS stored,
             count(*) FILTER (WHERE observed)::int AS observed,
             count(*) FILTER (WHERE observed AND age_h IS NULL)::int AS no_ts,
             count(*) FILTER (WHERE observed AND age_h < 0)::int AS future_ts,
             count(*) FILTER (WHERE observed AND age_h >= 0 AND age_h <= $1::float8 * 24)::int AS within,
             count(*) FILTER (WHERE observed AND age_h > $1::float8 * 24)::int AS outside,
             ${bucketCols},
             percentile_cont(ARRAY[0.25, 0.5, 0.75, 0.9, 0.95]) WITHIN GROUP (ORDER BY age_h) FILTER (WHERE observed AND age_h >= 0) AS pcts,
             max(age_h) FILTER (WHERE observed AND age_h >= 0) AS age_max
        FROM l GROUP BY source_id
    )
    SELECT s.id AS source_id, s.enabled, s.terms_status,
           COALESCE(a.stored, 0) AS stored, COALESCE(a.observed, 0) AS observed, COALESCE(a.no_ts, 0) AS no_ts, COALESCE(a.future_ts, 0) AS future_ts,
           COALESCE(a.within, 0) AS within, COALESCE(a.outside, 0) AS outside, ${bucketOut}, a.pcts, a.age_max
      FROM market_sources s LEFT JOIN agg a ON a.source_id = s.id
     WHERE ($3::uuid IS NULL OR s.id = $3::uuid)
     ORDER BY s.id`;
  const rows = await query<any>(sql, [freshnessDays, BUCKET_EDGES_HOURS, sourceId ?? null]);
  return rows.map((r) => {
    const buckets = Array.from({ length: BUCKET_COUNT }, (_, k) => Number(r[`b${k}`]));
    const valid = buckets.reduce((a, x) => a + x, 0);
    const p: (number | null)[] | null = Array.isArray(r.pcts) ? r.pcts : null;
    const pick = (i: number) => (valid > 0 && p && p[i] != null ? Number(p[i]) : null);
    return {
      sourceId: r.source_id, enabled: r.enabled, termsStatus: r.terms_status,
      stored: r.stored, observed: r.observed, observedWithoutTimestamp: r.no_ts, observedFutureTimestamp: r.future_ts,
      within: r.within, outside: r.outside,
      ageBuckets: valid > 0 ? buckets : null,
      ageHours: { p25: pick(0), p50: pick(1), p75: pick(2), p90: pick(3), p95: pick(4), max: valid > 0 && r.age_max != null ? Number(r.age_max) : null },
    };
  });
}

/* --------------------------- retrato diário --------------------------- */

/**
 * Grava (ou atualiza) o retrato do dia de TODAS as fontes, habilitadas ou não. Idempotente por (snapshot_date, source_id).
 * Somente leitura sobre market_listings. Quem chama (job) decide o que fazer com falhas; aqui o erro propaga para ficar observável.
 */
export async function captureFreshnessSnapshots(): Promise<{ sources: number; freshnessDays: number; elapsedMs: number }> {
  const started = Date.now();
  const { freshnessDays } = await getSettings();
  const rows = await computeFreshness(freshnessDays);
  for (const r of rows) {
    await query(
      `INSERT INTO market_freshness_snapshots (snapshot_date, source_id, source_enabled, source_terms_status, stored, observed, observed_without_timestamp,
         observed_future_timestamp, freshness_days_used, within_freshness, outside_freshness, age_buckets, age_hours_p25, age_hours_p50, age_hours_p75,
         age_hours_p90, age_hours_p95, age_hours_max, scheme_version)
       VALUES (current_date,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (snapshot_date, source_id) DO UPDATE SET
         source_enabled = EXCLUDED.source_enabled, source_terms_status = EXCLUDED.source_terms_status, stored = EXCLUDED.stored, observed = EXCLUDED.observed,
         observed_without_timestamp = EXCLUDED.observed_without_timestamp, observed_future_timestamp = EXCLUDED.observed_future_timestamp,
         freshness_days_used = EXCLUDED.freshness_days_used, within_freshness = EXCLUDED.within_freshness, outside_freshness = EXCLUDED.outside_freshness,
         age_buckets = EXCLUDED.age_buckets, age_hours_p25 = EXCLUDED.age_hours_p25, age_hours_p50 = EXCLUDED.age_hours_p50, age_hours_p75 = EXCLUDED.age_hours_p75,
         age_hours_p90 = EXCLUDED.age_hours_p90, age_hours_p95 = EXCLUDED.age_hours_p95, age_hours_max = EXCLUDED.age_hours_max,
         scheme_version = EXCLUDED.scheme_version, captured_at = now()`,
      [r.sourceId, r.enabled, r.termsStatus, r.stored, r.observed, r.observedWithoutTimestamp, r.observedFutureTimestamp, freshnessDays, r.within, r.outside,
        r.ageBuckets ? JSON.stringify(r.ageBuckets) : null, r.ageHours.p25, r.ageHours.p50, r.ageHours.p75, r.ageHours.p90, r.ageHours.p95, r.ageHours.max, SCHEME_VERSION]);
  }
  const elapsedMs = Date.now() - started;
  logger.info({ sources: rows.length, freshnessDays, elapsedMs }, 'retrato diário de frescor gravado');
  return { sources: rows.length, freshnessDays, elapsedMs };
}

/* --------------------------- leitura administrativa --------------------------- */

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const labels = Array.from({ length: BUCKET_COUNT }, (_, i) => bucketLabel(i));
const withLabels = (counts: number[] | null) => (counts ? counts.map((count, i) => ({ label: labels[i], count })) : null);

const NOTE = 'Telemetria interna do administrador: NÃO é indicador de mercado e não altera elegibilidade nem confiança. Idade é o tempo desde a última '
  + 'observação PELO SISTEMA (tempo de processamento), não a data de publicação ou atualização do anúncio. Anúncio não encontrado não significa vendido, removido ou indisponível.';

export async function getTelemetry(opts: { sourceId?: string; snapshotDays: number; runs: number }) {
  const { freshnessDays } = await getSettings();
  const sources = await query<any>('SELECT id, code, name, kind FROM market_sources WHERE ($1::uuid IS NULL OR id = $1::uuid) ORDER BY created_at', [opts.sourceId ?? null]);
  const fresh = new Map((await computeFreshness(freshnessDays, opts.sourceId)).map((f) => [f.sourceId, f]));
  const totalObserved = (await one<{ n: number }>("SELECT count(*)::int AS n FROM market_listings WHERE observed_status = 'observed'"))!.n;
  const runAgg = await query<any>(
    `SELECT source_id, count(*)::int AS total,
            count(*) FILTER (WHERE status='succeeded')::int AS succeeded, count(*) FILTER (WHERE status='partial')::int AS partial,
            count(*) FILTER (WHERE status='failed')::int AS failed, count(*) FILTER (WHERE status='running')::int AS running,
            max(finished_at) FILTER (WHERE status='succeeded') AS last_succeeded_at, max(finished_at) FILTER (WHERE status='partial') AS last_partial_at,
            max(finished_at) FILTER (WHERE status='failed') AS last_failed_at
       FROM market_ingestion_runs GROUP BY source_id`);
  const failureAgg = await query<any>(`SELECT source_id, error_code, count(*)::int AS n FROM market_ingestion_runs WHERE status IN ('failed','partial') GROUP BY 1,2`);
  const runBy = new Map(runAgg.map((r) => [r.source_id, r]));

  const outSources = sources.map((s) => {
    const f = fresh.get(s.id);
    const r = runBy.get(s.id);
    const adapter = getAdapterFor(s);
    const failures: Record<string, number> = {};
    for (const x of failureAgg) if (x.source_id === s.id) failures[x.error_code ?? 'sem_codigo'] = x.n;
    const observed = f?.observed ?? 0;
    return {
      id: s.id, code: s.code, name: s.name, kind: s.kind, enabled: f?.enabled ?? null, termsStatus: f?.termsStatus ?? null,
      coverage: adapter
        ? { declared: adapter.coverage ?? 'full', basis: 'declarada pelo adaptador instalado' }
        : { declared: null, basis: 'sem adaptador instalado: cobertura não determinada' },
      listings: { stored: f?.stored ?? 0, observed, observedWithoutTimestamp: f?.observedWithoutTimestamp ?? 0, observedFutureTimestamp: f?.observedFutureTimestamp ?? 0 },
      shareOfObserved: totalObserved > 0 ? { pct: pct(observed, totalObserved), basis: 'observados da fonte ÷ observados de todas as fontes (sem filtro de elegibilidade)' } : { pct: null, reason: 'não há anúncios observados' },
      freshness: observed > 0
        ? { freshnessDays, within: f!.within, outside: f!.outside, withinPct: pct(f!.within, observed), outsidePct: pct(f!.outside, observed), basis: 'idade desde a última observação pelo sistema' }
        : { freshnessDays, within: 0, outside: 0, withinPct: null, outsidePct: null, reason: 'fonte sem anúncios observados' },
      age: f?.ageBuckets
        ? { unit: 'hours', buckets: withLabels(f.ageBuckets), ...f.ageHours }
        : { unit: 'hours', buckets: null, available: false, reason: observed > 0 ? 'nenhum anúncio observado com timestamp válido' : 'fonte sem anúncios observados' },
      runs: {
        total: r?.total ?? 0, succeeded: r?.succeeded ?? 0, partial: r?.partial ?? 0, failed: r?.failed ?? 0, running: r?.running ?? 0,
        lastSucceededAt: r?.last_succeeded_at ?? null, lastPartialAt: r?.last_partial_at ?? null, lastFailedAt: r?.last_failed_at ?? null, failuresByCode: failures,
      },
      sufficiency: sufficiencyOf(r?.total ?? 0, r?.succeeded ?? 0, observed, adapter?.coverage ?? (adapter ? 'full' : null)),
    };
  });

  const snaps = await query<any>(
    `SELECT f.*, s.code FROM market_freshness_snapshots f JOIN market_sources s ON s.id = f.source_id
      WHERE f.snapshot_date >= current_date - $1::int AND ($2::uuid IS NULL OR f.source_id = $2::uuid) ORDER BY f.snapshot_date DESC, s.code`, [opts.snapshotDays, opts.sourceId ?? null]);
  const runs = await query<any>(
    `SELECT r.id, r.status, r.complete, r.started_at, r.finished_at, r.error_code, r.seen_count, r.rejected_count, s.code, m.*
       FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id LEFT JOIN market_run_metrics m ON m.run_id = r.id
      WHERE ($2::uuid IS NULL OR r.source_id = $2::uuid) ORDER BY r.started_at DESC LIMIT $1`, [opts.runs, opts.sourceId ?? null]);

  return {
    generatedAt: new Date().toISOString(), note: NOTE, freshnessDays,
    bucketScheme: { version: SCHEME_VERSION, unit: 'hours', labels, lowerEdgesHours: BUCKET_EDGES_HOURS, note: 'Escala de medição log2; nenhuma faixa significa "velho" ou "vencido".' },
    sources: outSources,
    snapshots: snaps.map((x) => ({
      date: x.snapshot_date, source: x.code, sourceEnabled: x.source_enabled, termsStatus: x.source_terms_status, stored: x.stored, observed: x.observed,
      observedWithoutTimestamp: x.observed_without_timestamp, observedFutureTimestamp: x.observed_future_timestamp, freshnessDaysUsed: x.freshness_days_used,
      within: x.within_freshness, outside: x.outside_freshness, withinPct: pct(x.within_freshness, x.observed), outsidePct: pct(x.outside_freshness, x.observed),
      ageBuckets: withLabels(x.age_buckets),
      ageHours: { p25: x.age_hours_p25, p50: x.age_hours_p50, p75: x.age_hours_p75, p90: x.age_hours_p90, p95: x.age_hours_p95, max: x.age_hours_max },
      schemeVersion: x.scheme_version, capturedAt: x.captured_at,
    })),
    runs: runs.map((x) => ({
      runId: x.id, source: x.code, status: x.status, errorCode: x.error_code, startedAt: x.started_at, finishedAt: x.finished_at,
      metrics: x.run_id
        ? {
          coverage: x.coverage, finishedCleanly: x.finished_cleanly, observedBefore: x.observed_before, matched: x.matched,
          reappearedAfterAbsence: x.reappeared_after_absence, created: x.created, duplicatesInRun: x.duplicates_in_run,
          gapBuckets: x.gap_buckets ? { buckets: withLabels(x.gap_buckets.counts), negative: x.gap_buckets.negative, invalid: x.gap_buckets.invalid } : null,
          pages: x.pages, ingestIntervalSeconds: x.ingest_interval_seconds, schemeVersion: x.scheme_version,
        }
        : null,
      metricsUnavailableReason: x.run_id ? undefined : 'execução sem métricas (anterior ao S0, interrompida antes de terminar ou falha na gravação)',
    })),
  };
}

/** Suficiência descritiva por fonte: apenas mínimos LÓGICOS (sem limiares inventados). */
function sufficiencyOf(total: number, succeeded: number, observed: number, coverage: string | null) {
  const reasons: string[] = [];
  if (total === 0) reasons.push('nenhuma execução registrada');
  else if (succeeded === 0) reasons.push('nenhuma execução bem-sucedida');
  else if (succeeded < 2) reasons.push('apenas 1 execução bem-sucedida: não há como comparar execuções');
  if (observed === 0) reasons.push('nenhum anúncio observado');
  if (coverage === 'sample') reasons.push('fonte de amostragem: nenhuma conclusão sobre ausência é possível');
  return { insufficient: reasons.length > 0, reasons };
}
