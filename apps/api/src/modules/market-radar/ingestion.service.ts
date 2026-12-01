import crypto from 'node:crypto';
import { one, query, withTransaction } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import { FEED_WATERMARK_SQL, LOCK_SOURCE_SQL, RUNNING_RUN_SQL, isRegressive, tx1Body } from '../../worker/bodies/run-claim.js';
import { releaseOrphanRunsForSource } from '../../worker/bodies/run-orphans.js';
import { tx3Body } from '../../worker/bodies/run-finalize.js';
import { RunConflictError, SourceMissingError, type IngestClaimPort, type JobIngestPort, type Tx0Outcome, type Tx1Request, type Tx1Result, type Tx3Request, type Tx3Result } from '../../shared/ingest-port.js';
import { audit } from '../../shared/audit.js';
import { conflict, notFound } from '../../shared/errors.js';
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
 * cada instrução após o bloqueio enxerga o que já foi confirmado. A instrução é a mesma do corpo da TX1 (`LOCK_SOURCE_SQL`).
 */
export async function lockSource(db: Queryable, sourceId: string) {
  const row = await one<{ id: string }>(LOCK_SOURCE_SQL, [sourceId], db);
  if (!row) throw notFound('Fonte não encontrada');
}

export const hasRunningRun = async (sourceId: string, db: Queryable) => Boolean(await one(RUNNING_RUN_SQL, [sourceId], db));

/** Marca d'água de sucesso: maior referência declarada por execução INTEGRALMENTE bem-sucedida. Failed/partial/stale/running nunca contam. Texto AAAA-MM-DD. */
export async function feedWatermark(sourceId: string, db: Queryable): Promise<string | null> {
  const r = await one<{ w: string | null }>(FEED_WATERMARK_SQL, [sourceId], db);
  return r?.w ?? null;
}

export { isRegressive };

export interface FeedClaim { run: { id: string; started_at: Date }; asOf: string | null; regressive: boolean; priorReference: string | null }

/* --------------- TX0 e TX1 (S0.2 PR 4, H2; SYSTEM_ARCHITECTURE §1 e §3.1): caminhos J e D sobre os mesmos corpos --------------- */

/**
 * G do caminho D (testes e scripts, sem worker): a graça da regra (a) da §8 aplicada às runs do caminho J vistas como dados. É o
 * padrão do DEPLOYMENT (`JOB_RECOVERY_GRACE_SECONDS`); o teste do H2 confere a igualdade com o padrão do protocolo.
 */
export const DIRECT_PATH_ORPHAN_GRACE_SECONDS = 30;

/** Erros dos corpos na forma HTTP de sempre (409/404), para que o caminho D e o J falhem como antes. */
function asHttp(e: unknown): unknown {
  if (e instanceof RunConflictError) return conflict(e.message);
  if (e instanceof SourceMissingError) return notFound(e.message);
  return e;
}

/**
 * Caminho D (SA §1, D-4): sem `ctx`, só em testes e scripts. TX0 e TX1 pelo `withTransaction` de `db/pool.ts` (BEGIN simples, sem
 * `SET LOCAL`), com os corpos compartilhados e o `PoolClient` como `TxHandle`; a run nasce com `job_id`/token nulos.
 */
const DIRECT_PATH: IngestClaimPort = Object.freeze({
  tx0: async (sourceId: string): Promise<Tx0Outcome> =>
    ({ kind: 'committed' as const, ...(await withTransaction((db) => releaseOrphanRunsForSource(db, sourceId, DIRECT_PATH_ORPHAN_GRACE_SECONDS))) }),
  tx1: (req: Tx1Request): Promise<Tx1Result> =>
    withTransaction((db) => tx1Body(db, { ...req, job: null, orphanGraceSeconds: DIRECT_PATH_ORPHAN_GRACE_SECONDS })),
  // TX3 do caminho D: uma execução, sem releitura (a releitura NV9 é do protocolo); erro = ROLLBACK de tudo e o erro original
  tx3: async (req: Tx3Request): Promise<Tx3Result> => {
    await withTransaction((db) => tx3Body(db, { ...req, job: null }));
    return { kind: 'confirmed', via: 'committed' };
  },
});

async function claim(port: IngestClaimPort, req: Tx1Request): Promise<Tx1Result> {
  try { return await port.tx1(req); } catch (e) { throw asHttp(e); }
}

/**
 * Reivindica o upload e cria a execução NA MESMA transação (a TX1 do feed de arquivo), sob o bloqueio da fonte: não há janela entre
 * verificar "sem execução ativa" e inserir a nova execução `running`. O `as_of` vem EXCLUSIVAMENTE do registro do upload reivindicado.
 * Upload que já não está `ready` (substituído) → null, sem criar execução, com a limpeza da mesma transação confirmada. Execução
 * ativa → 409 (o índice parcial único continua como segunda defesa). Caminho D.
 */
export async function claimFeedRun(source: Pick<SourceRow, 'id'>, uploadId: string): Promise<FeedClaim | null> {
  const r = await claim(DIRECT_PATH, { sourceId: source.id, uploadId });
  if (r.kind === 'upload_not_claimable') return null;
  if (r.kind === 'already_confirmed') throw new Error('guarda F-03 no caminho D'); // impossível: a guarda é só do caminho J
  return { run: r.run, asOf: r.asOf, regressive: r.regressive, priorReference: r.priorReference };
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

/** Guarda F-03 (SA §5.4; D4-10): o job já tem run confirmada; nada foi coletado nem escrito. Não é falha de ingestão. */
export interface AlreadyConfirmed { status: 'already_confirmed' }

export interface RunOptions { maxPages?: number; actorId?: string; telemetry?: boolean; upload?: { id: string } }

/**
 * Uma coleta completa de uma fonte. Garantias:
 *  - só roda com termos aprovados (isRunnable);
 *  - só UMA coleta ativa por fonte;
 *  - anúncio só vira "não observado" depois de coletas COMPLETAS e bem-sucedidas sem vê-lo (nunca por falha, limite ou resposta vazia);
 *  - "não observado" ≠ vendido; remoção de anúncio nunca é tratada como venda;
 *  - fonte de AMOSTRA (`coverage: 'sample'`) nunca conta ausência: `complete` fica falso mesmo com a coleta concluída sem erro.
 *
 * Caminho D (SA §1): chamada direta sem `ctx`, só em testes e scripts. O worker usa `runSourceForJob` (caminho J).
 */
export async function runSource(code: string, opts: RunOptions = {}): Promise<RunResult> {
  const r = await runSourceWith(code, opts, DIRECT_PATH, null);
  if (r.status === 'already_confirmed') throw new Error('guarda F-03 no caminho D'); // impossível: a guarda é só do caminho J
  return r;
}

/** Caminho J (SA §1; PR 4, H2): TX0 e TX1 pelas unidades do protocolo, pelo porto do `ctx` (D4-8). */
export function runSourceForJob(code: string, port: JobIngestPort, opts: RunOptions = {}): Promise<RunResult | AlreadyConfirmed> {
  return runSourceWith(code, opts, port, port.jobId);
}

async function runSourceWith(code: string, opts: RunOptions, port: IngestClaimPort, jobId: string | null): Promise<RunResult | AlreadyConfirmed> {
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

  // TX0 + TX1 (SA §3.1). Feed de arquivo (S0.1): só a TX1, com a limpeza da fonte DENTRO dela, e a execução nasce JÁ vinculada ao upload
  // reivindicado; o `as_of` vem só do registro desse upload (nunca de "o último pendente"). Demais fontes: a TX0 (limpeza em transação
  // própria, confirmada qualquer que seja a TX1) e a TX1 (lock da fonte, 409, fences do caminho J e guarda F-03).
  let run: { id: string; started_at: Date };
  let sourceAsOf: string | null = null;
  if (opts.upload) {
    const r = await claim(port, { sourceId: source.id, uploadId: opts.upload.id });
    if (r.kind === 'upload_not_claimable') throw new UploadNotClaimableError(opts.upload.id);
    if (r.kind === 'already_confirmed') throw new Error('guarda F-03 em feed de arquivo'); // impossível: o corpo só a aplica sem upload
    run = r.run; sourceAsOf = r.asOf;
  } else {
    await port.tx0(source.id);
    const r = await claim(port, { sourceId: source.id, uploadId: null });
    if (r.kind === 'already_confirmed') {
      logger.info({ event: 'market.ingest_already_confirmed', source: code, jobId }, 'coleta já confirmada por este job: nada a coletar (guarda F-03)');
      return { status: 'already_confirmed' };
    }
    if (r.kind === 'upload_not_claimable') throw new Error('upload na TX1 sem upload'); // impossível: o corpo só o devolve com upload
    run = r.run;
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

  // TX3 (SA §3.3): todo desfecho de negócio termina aqui; exceção, abort e `shutdown` nunca (TX-F, H5). TX3 não confirmada
  // lança sem o `fail()` genérico: a run fica `running` (liberada depois pela regra (a) da §8), o upload `ready` e as linhas
  // brutas preservadas, como na TX-F que desiste sem escrever.
  const finalize = (o: Pick<Tx3Request, 'status' | 'complete' | 'errorCode' | 'errorMessage' | 'absences' | 'retry'>) =>
    port.tx3({ runId: run.id, counters: { ...c }, upload: opts.upload ? { id: opts.upload.id, ingested: o.status === 'succeeded' } : null, ...o });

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
      // TX3 (SA §3.5): run `partial`/`rate_limited`, upload `failed`, linhas apagadas e o retry só com o CAS da run
      await finalize({ status: 'partial', complete: false, errorCode: 'rate_limited', errorMessage: e.message, absences: null,
        retry: { type: 'market.ingest', payload: { source: code }, runAt: new Date(Date.now() + e.retryAfterSeconds * 1000), dedupKey: `market.ingest:${code}:retry` } });
      await record('stopped_early', false);
      return { runId: run.id, status: 'partial', complete: false, counters: c, requeued: true };
    }
    await fail(run.id, (e as Error).name === 'SourceUnavailableError' ? 'unavailable' : 'error', (e as Error).message);
    await record('stopped_early', false);
    throw e;
  }

  // Proteções contra "remoção em massa" por falha silenciosa da fonte.
  const observedBefore = (await one<{ n: number }>("SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1 AND observed_status = 'observed'", [source.id]))!.n;
  if (exhausted && c.seen > 0 && c.rejected === c.seen) {
    await finalize({ status: 'failed', complete: false, errorCode: 'all_rejected', errorMessage: 'todos os itens foram rejeitados (formato mudou?)', absences: null, retry: null });
    await record('untrusted', false); return { runId: run.id, status: 'failed', complete: false, counters: c };
  }
  if (exhausted && c.seen === 0 && observedBefore > 0) {
    await finalize({ status: 'failed', complete: false, errorCode: 'empty_response', errorMessage: 'a fonte devolveu zero itens, mas há anúncios observados: resposta vazia não é tratada como remoção', absences: null, retry: null });
    await record('untrusted', false); return { runId: run.id, status: 'failed', complete: false, counters: c };
  }

  // Só uma fonte de cobertura COMPLETA, percorrida até o fim sem falha, é um retrato completo. Amostra nunca é.
  const complete = exhausted && coverage === 'full';
  const status = exhausted ? 'succeeded' : 'partial';
  // TX3: ausências (só coleta completa: quem não foi visto acumula uma ausência e só vira "não observado" ao atingir o limite),
  // upload e linhas brutas do feed de arquivo e o status final da run, na mesma transação
  await finalize({ status, complete, errorCode: exhausted ? null : 'page_limit', errorMessage: null,
    absences: complete ? { sourceId: source.id, startedAt: run.started_at, threshold: source.missed_runs_threshold } : null, retry: null });
  logger.info({ source: code, runId: run.id, status, coverage, complete, ...c }, 'coleta de mercado concluída');
  // exhausted → percorreu a fonte inteira (full/sample); senão parou no limite de páginas (incomplete). Nunca "completa" se parou antes.
  await record(exhausted ? 'exhausted' : 'stopped_early', exhausted);
  return { runId: run.id, status, complete, coverage, counters: c };
}
