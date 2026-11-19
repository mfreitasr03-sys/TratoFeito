import crypto from 'node:crypto';
import { one, query, withTransaction } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { conflict, notFound } from '../../shared/errors.js';
import { enqueue } from '../../shared/jobs.js';
import { logger } from '../../shared/logger.js';
import { normalizeCandidate, type Aliases, type NormalizedListing } from './normalize.js';
import { getAdapterFor, isFileFeed } from './sources/registry.js';
import { RateLimitedError, TermsNotApprovedError, type SourceCoverage } from './sources/types.js';
import { saveRunMetrics } from './telemetry.service.js';
import { RunProbe, coverageOf, type RunOutcome } from './telemetry.js';

export interface SourceRow {
  id: string; code: string; name: string; kind: string; terms_status: string; enabled: boolean;
  allowed_uses: { store?: boolean; display?: boolean; aggregate?: boolean; redistribute?: boolean };
  ingest_interval_seconds: number; missed_runs_threshold: number;
}

/** Trava jurídica/operacional: só coleta com fonte habilitada, termos aprovados e permissão expressa de armazenar. */
export const isRunnable = (s: SourceRow) => s.enabled && s.terms_status === 'approved' && s.allowed_uses?.store === true;

const MAX_PAGES = 2000;
const STALE_RUN_MINUTES = 60;

/* ------------------------- feeds de arquivo: serialização e vínculo upload → execução (S0.1) ------------------------- */

export const UPLOAD_BLOCKED_MESSAGE = 'Há uma coleta em andamento para esta fonte. Aguarde a conclusão e envie o arquivo novamente.';

/** O upload escolhido já não está `ready` (foi substituído antes da reivindicação): nenhuma execução é criada. */
export class UploadNotClaimableError extends Error {
  constructor(public uploadId: string) { super('upload não está mais pendente (substituído antes da reivindicação)'); this.name = 'UploadNotClaimableError'; }
}

/**
 * Serialização por fonte: upload e reivindicação de execução tomam ESTE mesmo bloqueio no início da transação.
 * `FOR NO KEY UPDATE` (e não `FOR UPDATE`) para não conflitar com o `FOR KEY SHARE` das chaves estrangeiras: gravar anúncios/execuções da
 * fonte não espera o upload. Ordem de bloqueio única: fonte → upload (nunca o inverso). Exige READ COMMITTED (padrão do PostgreSQL), em que
 * cada instrução após o bloqueio enxerga o que já foi confirmado.
 */
export async function lockSource(db: Queryable, sourceId: string) {
  const row = await one<{ id: string }>('SELECT id FROM market_sources WHERE id = $1 FOR NO KEY UPDATE', [sourceId], db);
  if (!row) throw notFound('Fonte não encontrada');
}

export const hasRunningRun = async (sourceId: string, db: Queryable) =>
  Boolean(await one("SELECT 1 FROM market_ingestion_runs WHERE source_id = $1 AND status = 'running'", [sourceId], db));

/** Marca d'água de sucesso: maior referência declarada por execução INTEGRALMENTE bem-sucedida. Failed/partial/stale/running nunca contam. Texto AAAA-MM-DD. */
export async function feedWatermark(sourceId: string, db: Queryable): Promise<string | null> {
  const r = await one<{ w: string | null }>("SELECT max(source_as_of)::text AS w FROM market_ingestion_runs WHERE source_id = $1 AND status = 'succeeded'", [sourceId], db);
  return r?.w ?? null;
}

/** Regressivo = referência declarada MENOR que a marca d'água. Sem referência declarada ou sem marca: nunca regressivo. (AAAA-MM-DD compara como texto.) */
export const isRegressive = (asOf: string | null, watermark: string | null) => asOf !== null && watermark !== null && asOf < watermark;

export interface FeedClaim { run: { id: string; started_at: Date }; asOf: string | null; regressive: boolean; priorReference: string | null }

/**
 * Reivindica o upload e cria a execução NA MESMA transação, sob o bloqueio da fonte: não há janela entre verificar "sem execução ativa" e
 * inserir a nova execução `running`. O `as_of` vem EXCLUSIVAMENTE do registro do upload reivindicado. Upload que já não está `ready`
 * (substituído) → null, sem criar execução. Execução ativa → 409 (o índice parcial único continua como segunda defesa).
 */
export async function claimFeedRun(source: Pick<SourceRow, 'id'>, uploadId: string): Promise<FeedClaim | null> {
  return withTransaction(async (db) => {
    await lockSource(db, source.id);
    // Execução órfã (worker que morreu) não trava a fonte para sempre: mesma regra de sempre.
    await query(`UPDATE market_ingestion_runs SET status='failed', finished_at=now(), error_code='stale', error_message='coleta interrompida' WHERE source_id=$1 AND status='running' AND started_at < now() - ($2 || ' minutes')::interval`, [source.id, String(STALE_RUN_MINUTES)], db);
    if (await hasRunningRun(source.id, db)) throw conflict('Já existe uma coleta em andamento para esta fonte.');
    const up = await one<{ as_of: string | null }>("SELECT as_of::text AS as_of FROM market_feed_uploads WHERE id = $1 AND source_id = $2 AND status = 'ready' FOR UPDATE", [uploadId, source.id], db);
    if (!up) return null;
    const watermark = await feedWatermark(source.id, db);
    const regressive = isRegressive(up.as_of, watermark);
    const priorReference = up.as_of === null ? null : watermark;
    let run: { id: string; started_at: Date };
    try {
      run = (await one<{ id: string; started_at: Date }>('INSERT INTO market_ingestion_runs (source_id, source_as_of, feed_upload_id) VALUES ($1, $2::date, $3) RETURNING id, started_at', [source.id, up.as_of, uploadId], db))!;
    } catch (e) {
      if ((e as any).code === '23505') throw conflict('Já existe uma coleta em andamento para esta fonte.');
      throw e;
    }
    await query('UPDATE market_feed_uploads SET run_id = $2, regressive = $3, prior_reference = $4::date WHERE id = $1', [uploadId, run.id, regressive, priorReference], db);
    return { run, asOf: up.as_of, regressive, priorReference };
  });
}

export async function loadAliases(): Promise<Aliases> {
  const rows = await query<{ kind: string; brand_key: string; alias_key: string; canonical_key: string }>('SELECT kind, brand_key, alias_key, canonical_key FROM catalog_aliases');
  const a: Aliases = { brand: new Map(), model: new Map() };
  for (const r of rows) {
    if (r.kind === 'brand') a.brand.set(r.alias_key, r.canonical_key);
    else a.model.set(`${r.brand_key}|${r.alias_key}`, r.canonical_key);
  }
  return a;
}

/** Agrupa PROVÁVEIS duplicados entre fontes diferentes (mesma impressão digital). Não funde nem apaga nada. */
async function assignGroup(db: Queryable, listingId: string, sourceId: string, fingerprint: string) {
  const others = await query<{ id: string; duplicate_group_id: string | null }>(
    'SELECT id, duplicate_group_id FROM market_listings WHERE fingerprint = $1 AND source_id <> $2 LIMIT 50', [fingerprint, sourceId], db);
  if (!others.length) { await query('UPDATE market_listings SET duplicate_group_id = NULL WHERE id = $1 AND duplicate_group_id IS NOT NULL', [listingId], db); return; }
  const group = others.find((o) => o.duplicate_group_id)?.duplicate_group_id ?? crypto.randomUUID();
  await query('UPDATE market_listings SET duplicate_group_id = $2 WHERE id = ANY($1::uuid[])', [[listingId, ...others.map((o) => o.id)], group], db);
}

interface Counters { seen: number; created: number; updated: number; priceChanges: number; rejected: number }

const ATTRS = ['version', 'mileage', 'fuel', 'transmission', 'state', 'city', 'seller_type', 'manufacture_year', 'model_year'] as const;
const attrOf = (n: NormalizedListing): Record<(typeof ATTRS)[number], unknown> => ({
  version: n.version, mileage: n.mileage, fuel: n.fuel, transmission: n.transmission, state: n.state, city: n.city,
  seller_type: n.sellerType, manufacture_year: n.manufactureYear, model_year: n.modelYear,
});

/** `probe` é só observação (telemetria S0): métodos que nunca lançam e nunca influenciam a lógica abaixo. */
async function processBatch(db: Queryable, source: SourceRow, runId: string, items: NormalizedListing[], c: Counters, probe?: RunProbe, sourceAsOf: string | null = null) {
  if (!items.length) return;
  const existing = new Map<string, any>();
  for (const r of await query<any>('SELECT * FROM market_listings WHERE source_id = $1 AND external_id = ANY($2::text[])', [source.id, items.map((i) => i.externalId)], db)) existing.set(r.external_id, r);

  for (const n of items) {
    await query(
      `INSERT INTO vehicle_catalog (category, brand_key, model_key, brand, model) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [n.category, n.brandKey, n.modelKey, n.brand, n.model], db);
    const status = n.available ? 'observed' : 'not_seen';
    const cur = existing.get(n.externalId);
    if (!cur) {
      const row = await one<{ id: string }>(
        `INSERT INTO market_listings (source_id, external_id, category, brand_key, model_key, version_key, brand, model, version, manufacture_year, model_year,
           mileage, fuel, transmission, state, city, seller_type, price_cents, observed_status, fingerprint, ref_vehicle_id, source_as_of, first_source_as_of)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::date,$22::date) RETURNING id`,
        // Referência da fonte (S0.1) só para observação disponível; sem referência declarada fica NULL (nunca inferida).
        [source.id, n.externalId, n.category, n.brandKey, n.modelKey, n.versionKey, n.brand, n.model, n.version, n.manufactureYear, n.modelYear,
          n.mileage, n.fuel, n.transmission, n.state, n.city, n.sellerType, n.priceCents, status, n.fingerprint, n.refVehicleId, n.available ? sourceAsOf : null], db);
      await query(`INSERT INTO market_listing_changes (listing_id, run_id, type, new_value) VALUES ($1,$2,'first_seen',$3)`,
        [row!.id, runId, JSON.stringify({ priceCents: n.priceCents, observedStatus: status })], db);
      await assignGroup(db, row!.id, source.id, n.fingerprint);
      c.created++;
      probe?.newListing();
      continue;
    }

    // Telemetria: o estado ANTERIOR (cur) ainda não foi atualizado aqui; o intervalo desde a última observação é medido agora.
    probe?.existing(cur, n.available !== false);
    let changed = false;
    if (Number(cur.price_cents) !== n.priceCents) {
      await query(`INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value) VALUES ($1,$2,'price',$3,$4)`,
        [cur.id, runId, JSON.stringify({ priceCents: Number(cur.price_cents) }), JSON.stringify({ priceCents: n.priceCents })], db);
      c.priceChanges++; changed = true;
    }
    if (cur.observed_status !== status) {
      await query(`INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value) VALUES ($1,$2,'availability',$3,$4)`,
        [cur.id, runId, JSON.stringify({ observedStatus: cur.observed_status }), JSON.stringify({ observedStatus: status, reason: n.available ? 'seen_again' : 'reported_unavailable_by_source' })], db);
      changed = true;
    }
    const next = attrOf(n); const diffOld: Record<string, unknown> = {}; const diffNew: Record<string, unknown> = {};
    for (const k of ATTRS) if ((cur[k] ?? null) !== (next[k] ?? null)) { diffOld[k] = cur[k] ?? null; diffNew[k] = next[k] ?? null; }
    if (Object.keys(diffNew).length) {
      await query(`INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value) VALUES ($1,$2,'attributes',$3,$4)`,
        [cur.id, runId, JSON.stringify(diffOld), JSON.stringify(diffNew)], db);
      changed = true;
    }
    await query(
      `UPDATE market_listings SET category=$2, brand_key=$3, model_key=$4, version_key=$5, brand=$6, model=$7, version=$8, manufacture_year=$9, model_year=$10,
              mileage=$11, fuel=$12, transmission=$13, state=$14, city=$15, seller_type=$16, price_cents=$17, observed_status=$18, fingerprint=$19,
              ref_vehicle_id=COALESCE($20, ref_vehicle_id), missed_runs = CASE WHEN $21 THEN 0 ELSE missed_runs END,
              last_seen_at = CASE WHEN $21 THEN now() ELSE last_seen_at END, updated_at = CASE WHEN $22 THEN now() ELSE updated_at END,
              -- S0.1: referência da fonte. Atômica no SQL e monotônica: GREATEST ignora NULL (sem referência = sem efeito); a primeira nunca é trocada.
              -- Não altera updated_at nem gera histórico: gravar F não é "mudança" do anúncio.
              source_as_of = CASE WHEN $21 THEN GREATEST(source_as_of, $23::date) ELSE source_as_of END,
              first_source_as_of = CASE WHEN $21 THEN COALESCE(first_source_as_of, $23::date) ELSE first_source_as_of END
        WHERE id = $1`,
      [cur.id, n.category, n.brandKey, n.modelKey, n.versionKey, n.brand, n.model, n.version, n.manufactureYear, n.modelYear, n.mileage, n.fuel,
        n.transmission, n.state, n.city, n.sellerType, n.priceCents, status, n.fingerprint, n.refVehicleId, n.available, changed, sourceAsOf], db);
    if (cur.fingerprint !== n.fingerprint) await assignGroup(db, cur.id, source.id, n.fingerprint);
    if (changed) c.updated++;
  }
}

export interface RunResult { runId: string; status: 'succeeded' | 'partial' | 'failed'; complete: boolean; coverage?: SourceCoverage; counters: Counters; requeued?: boolean }

/**
 * Uma coleta completa de uma fonte. Garantias:
 *  - só roda com termos aprovados (isRunnable);
 *  - só UMA coleta ativa por fonte;
 *  - anúncio só vira "não observado" depois de coletas COMPLETAS e bem-sucedidas sem vê-lo (nunca por falha, limite ou resposta vazia);
 *  - "não observado" ≠ vendido; remoção de anúncio nunca é tratada como venda;
 *  - fonte de AMOSTRA (`coverage: 'sample'`) nunca conta ausência: `complete` fica falso mesmo com a coleta concluída sem erro.
 */
export async function runSource(code: string, opts: { maxPages?: number; actorId?: string; telemetry?: boolean; upload?: { id: string } } = {}): Promise<RunResult> {
  const source = await one<SourceRow>('SELECT * FROM market_sources WHERE code = $1', [code]);
  if (!source) throw notFound('Fonte não encontrada');
  const c: Counters = { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 };

  const fail = async (runId: string | null, errorCode: string, message: string) => {
    if (runId) await query(`UPDATE market_ingestion_runs SET status='failed', finished_at=now(), error_code=$2, error_message=$3, seen_count=$4, created_count=$5, updated_count=$6, price_changes=$7, rejected_count=$8 WHERE id=$1`,
      [runId, errorCode, message.slice(0, 500), c.seen, c.created, c.updated, c.priceChanges, c.rejected]);
  };

  if (!isRunnable(source)) {
    await audit({ actorId: opts.actorId, action: 'market.ingest_blocked', entityType: 'market_source', entityId: source.id, data: { code, terms: source.terms_status, enabled: source.enabled } });
    throw new TermsNotApprovedError(`A fonte "${code}" não está habilitada com termos aprovados para armazenamento.`);
  }
  const adapter = getAdapterFor(source);
  if (!adapter) throw new Error(`Nenhum adaptador registrado para a fonte "${code}".`);
  const coverage: SourceCoverage = adapter.coverage ?? 'full';

  // Feed de arquivo (S0.1): a execução nasce JÁ vinculada ao upload reivindicado, na mesma transação e sob o bloqueio da fonte. O `as_of` vem
  // só do registro desse upload (nunca de "o último pendente"). Demais fontes seguem o caminho de sempre.
  let run: { id: string; started_at: Date };
  let sourceAsOf: string | null = null;
  if (opts.upload) {
    const claim = await claimFeedRun(source, opts.upload.id);
    if (!claim) throw new UploadNotClaimableError(opts.upload.id);
    run = claim.run; sourceAsOf = claim.asOf;
  } else {
    // Coleta que ficou "running" por um worker que morreu não pode travar a fonte para sempre.
    await query(`UPDATE market_ingestion_runs SET status='failed', finished_at=now(), error_code='stale', error_message='coleta interrompida' WHERE source_id=$1 AND status='running' AND started_at < now() - ($2 || ' minutes')::interval`, [source.id, String(STALE_RUN_MINUTES)]);
    try {
      run = (await one<{ id: string; started_at: Date }>('INSERT INTO market_ingestion_runs (source_id) VALUES ($1) RETURNING id, started_at', [source.id]))!;
    } catch (e) {
      if ((e as any).code === '23505') throw conflict('Já existe uma coleta em andamento para esta fonte.');
      throw e;
    }
  }

  // Telemetria (S0): observação pura. Desligável por `telemetry: false` (usado para provar equivalência); nunca altera a coleta.
  const probe = opts.telemetry === false ? undefined : new RunProbe(run.started_at);
  // Base ANTES da coleta (o `observedBefore` mais abaixo é calculado depois do laço e serve só à proteção de resposta vazia).
  if (probe) { try { probe.observedBefore = (await one<{ n: number }>("SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1 AND observed_status = 'observed'", [source.id]))!.n; } catch { /* fica nulo: desconhecido, não inventado */ } }
  // Grava as métricas ao final de qualquer desfecho; nunca lança (saveRunMetrics trata o próprio erro).
  const record = async (outcome: RunOutcome, succeeded: boolean) => {
    if (!probe) return;
    try { await saveRunMetrics({ runId: run.id, coverage: coverageOf(outcome, coverage), probe, pages: pagesDone, intervalSeconds: isFileFeed(source) ? null : source.ingest_interval_seconds, succeeded }); }
    catch (e) { logger.warn({ runId: run.id, err: (e as Error).message.slice(0, 300) }, 'telemetria: falha inesperada (a coleta não foi afetada)'); }
  };

  const aliases = await loadAliases();
  const maxPages = opts.maxPages ?? MAX_PAGES;
  let cursor: string | null = null; let pages = 0; let exhausted = false; let pagesDone = 0;
  try {
    while (pages < maxPages) {
      const page = await adapter.fetchPage(cursor);
      pages++; pagesDone = pages;
      const valid = new Map<string, NormalizedListing>();
      for (const raw of page.items) {
        c.seen++;
        try { const n = normalizeCandidate(adapter.normalize(raw), aliases); if (valid.has(n.externalId)) probe?.duplicateInPage(); valid.set(n.externalId, n); }
        catch (e) { c.rejected++; logger.warn({ source: code, err: (e as Error).message.slice(0, 200) }, 'item rejeitado na normalização'); }
      }
      await withTransaction((db) => processBatch(db, source, run.id, [...valid.values()], c, probe, sourceAsOf));
      cursor = page.nextCursor;
      if (cursor === null) { exhausted = true; break; }
    }
  } catch (e) {
    if (e instanceof RateLimitedError) {
      await query(`UPDATE market_ingestion_runs SET status='partial', complete=false, finished_at=now(), error_code='rate_limited', error_message=$2, seen_count=$3, created_count=$4, updated_count=$5, price_changes=$6, rejected_count=$7 WHERE id=$1`,
        [run.id, e.message.slice(0, 500), c.seen, c.created, c.updated, c.priceChanges, c.rejected]);
      await enqueue('market.ingest', { source: code }, { runAt: new Date(Date.now() + e.retryAfterSeconds * 1000), dedupKey: `market.ingest:${code}:retry` });
      await record('stopped_early', false);
      return { runId: run.id, status: 'partial', complete: false, counters: c, requeued: true };
    }
    await fail(run.id, (e as Error).name === 'SourceUnavailableError' ? 'unavailable' : 'error', (e as Error).message);
    await record('stopped_early', false);
    throw e;
  }

  // Proteções contra "remoção em massa" por falha silenciosa da fonte.
  const observedBefore = (await one<{ n: number }>("SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1 AND observed_status = 'observed'", [source.id]))!.n;
  if (exhausted && c.seen > 0 && c.rejected === c.seen) { await fail(run.id, 'all_rejected', 'todos os itens foram rejeitados (formato mudou?)'); await record('untrusted', false); return { runId: run.id, status: 'failed', complete: false, counters: c }; }
  if (exhausted && c.seen === 0 && observedBefore > 0) { await fail(run.id, 'empty_response', 'a fonte devolveu zero itens, mas há anúncios observados: resposta vazia não é tratada como remoção'); await record('untrusted', false); return { runId: run.id, status: 'failed', complete: false, counters: c }; }

  // Só uma fonte de cobertura COMPLETA, percorrida até o fim sem falha, é um retrato completo. Amostra nunca é.
  const complete = exhausted && coverage === 'full';
  if (complete) {
    // Coleta completa: quem não foi visto acumula uma ausência; só vira "não observado" ao atingir o limite configurado.
    await withTransaction(async (db) => {
      const missed = await query<{ id: string; missed_runs: number }>(
        `UPDATE market_listings SET missed_runs = missed_runs + 1, updated_at = now()
          WHERE source_id = $1 AND observed_status = 'observed' AND last_seen_at < $2 RETURNING id, missed_runs`, [source.id, run.started_at], db);
      const gone = missed.filter((m) => m.missed_runs >= source.missed_runs_threshold).map((m) => m.id);
      if (gone.length) {
        await query(`UPDATE market_listings SET observed_status = 'not_seen', updated_at = now() WHERE id = ANY($1::uuid[])`, [gone], db);
        await query(
          `INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value)
           SELECT x, $2, 'availability', '{"observedStatus":"observed"}'::jsonb, $3::jsonb FROM unnest($1::uuid[]) AS x`,
          [gone, run.id, JSON.stringify({ observedStatus: 'not_seen', reason: 'not_seen_in_complete_runs', threshold: source.missed_runs_threshold })], db);
      }
    });
  }

  const status = exhausted ? 'succeeded' : 'partial';
  await query(`UPDATE market_ingestion_runs SET status=$2, complete=$3, finished_at=now(), error_code=$4, seen_count=$5, created_count=$6, updated_count=$7, price_changes=$8, rejected_count=$9 WHERE id=$1`,
    [run.id, status, complete, exhausted ? null : 'page_limit', c.seen, c.created, c.updated, c.priceChanges, c.rejected]);
  logger.info({ source: code, runId: run.id, status, coverage, complete, ...c }, 'coleta de mercado concluída');
  // exhausted → percorreu a fonte inteira (full/sample); senão parou no limite de páginas (incomplete). Nunca "completa" se parou antes.
  await record(exhausted ? 'exhausted' : 'stopped_early', exhausted);
  return { runId: run.id, status, complete, coverage, counters: c };
}
