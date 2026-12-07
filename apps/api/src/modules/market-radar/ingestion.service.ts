import { one, query } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import { FEED_WATERMARK_SQL, LOCK_SOURCE_SQL, RUNNING_RUN_SQL, isRegressive } from '../../worker/bodies/run-claim.js';
import {
  IngestAbortedError, IngestPortClosedError, LeaseLostError, RunConflictError, SourceMissingError, Tx3NotConfirmedError, TxDeadlineExceededError, abortCode,
  type IngestClaimPort, type JobIngestPort, type Tx1Request, type Tx1Result, type Tx2Result, type Tx3Request, type TxfCode, type TxfResult,
} from '../../shared/ingest-port.js';
import { conflict, notFound } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { normalizeCandidate, type Aliases, type NormalizedListing } from './normalize.js';
import { getAdapterFor, isFileFeed } from './sources/registry.js';
import { RateLimitedError, TermsNotApprovedError, type SourceCoverage } from './sources/types.js';
import { RunProbe, SCHEME_VERSION, coverageOf, type RunOutcome } from './telemetry.js';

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

/* --------------- TX0–TX3 (S0.2 PR 4, H2–H4; SYSTEM_ARCHITECTURE §1, §3.1–§3.3): núcleo comum, porto recebido --------------- */
/* O caminho D (testes e scripts) fica em `ingestion.direct.ts`, que nenhum módulo de `src/` importa (S5; PR 4, H4). */

/** Erros dos corpos na forma HTTP de sempre (409/404), para que o caminho D e o J falhem como antes. */
function asHttp(e: unknown): unknown {
  if (e instanceof RunConflictError) return conflict(e.message);
  if (e instanceof SourceMissingError) return notFound(e.message);
  return e;
}

/** TX1 pelo porto recebido, com os erros dos corpos na forma HTTP de sempre. Compartilhado pelos caminhos J e D. */
export async function claimRun(port: IngestClaimPort, req: Tx1Request): Promise<Tx1Result> {
  try { return await port.tx1(req); } catch (e) { throw asHttp(e); }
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

interface Counters { seen: number; created: number; updated: number; priceChanges: number; rejected: number }

export interface RunResult { runId: string; status: 'succeeded' | 'partial' | 'failed'; complete: boolean; coverage?: SourceCoverage; counters: Counters; requeued?: boolean }

/** Guarda F-03 (SA §5.4; D4-10): o job já tem run confirmada; nada foi coletado nem escrito. Não é falha de ingestão. */
export interface AlreadyConfirmed { status: 'already_confirmed' }

export interface RunOptions {
  maxPages?: number; actorId?: string; telemetry?: boolean; upload?: { id: string };
  /** `ctx.signal` do job (caminho J; PR 4, H4): verificado antes de cada página; abortado → `IngestAbortedError` e TX-F com o motivo tipado (H5). */
  signal?: AbortSignal;
}

/**
 * Uma coleta completa de uma fonte. Garantias:
 *  - só roda com termos aprovados (isRunnable);
 *  - só UMA coleta ativa por fonte;
 *  - anúncio só vira "não observado" depois de coletas COMPLETAS e bem-sucedidas sem vê-lo (nunca por falha, limite ou resposta vazia);
 *  - "não observado" ≠ vendido; remoção de anúncio nunca é tratada como venda;
 *  - fonte de AMOSTRA (`coverage: 'sample'`) nunca conta ausência: `complete` fica falso mesmo com a coleta concluída sem erro.
 *
 * O núcleo recebe o porto explicitamente (TX0–TX3), sem porto padrão: o caminho J o recebe do `ctx` (`runSourceForJob`); o caminho D
 * (testes e scripts) fica em `ingestion.direct.ts`, que nenhum módulo de `src/` importa (S5).
 */
/** Porto do caminho J (tem `path: 'J'`); o porto D não tem. */
const isJobPort = (p: IngestClaimPort): p is JobIngestPort => (p as Partial<JobIngestPort>).path === 'J';

/** Caminho J (SA §1; PR 4, H2): TX0 e TX1 pelas unidades do protocolo, pelo porto do `ctx` (D4-8). */
export function runSourceForJob(code: string, port: JobIngestPort, opts: RunOptions = {}): Promise<RunResult | AlreadyConfirmed> {
  return runSourceWith(code, opts, port, port.jobId);
}

/**
 * Código da TX-F para uma exceção depois da TX1 (SA §3.4 e §3.5; decisões D-H5-3, D-H5-4 e D-H5-8). `null` = nenhuma TX-F:
 * - TX3 `lost` (§3.3, (iii): fim) ou `indeterminate` (regra C da §5.4: nada mais é escrito);
 * - porto fechado pelo ciclo: a decisão final é do ciclo (D-H5-1).
 * Demais: `timeout` para `57014` e `TxDeadlineExceeded` (TX2/TX3); `lease_lost` para fence com 0 linhas; abort pelo motivo tipado
 * do sinal (`shutdown` ou `lease_lost`); `unavailable` só para `SourceUnavailableError`; o resto, `error` (inclusive orçamento
 * esgotado e resultado desconhecido da TX2). O código nunca decide a posse: quem decide é o fence da TX-F.
 */
export function txfCodeFor(e: unknown, signal?: AbortSignal): TxfCode | null {
  if (e instanceof IngestPortClosedError) return null;
  if (e instanceof Tx3NotConfirmedError) {
    if (e.state !== 'not_confirmed') return null;
    if (e.detail === '57014' || e.detail === 'deadline') return 'timeout';
    return e.detail === 'signal' ? abortCode(signal) : 'error';
  }
  if (e instanceof IngestAbortedError) return abortCode(signal);
  if (e instanceof LeaseLostError) return 'lease_lost';
  if (e instanceof TxDeadlineExceededError || (e as { code?: unknown } | null)?.code === '57014') return 'timeout';
  if ((e as Error | null)?.name === 'SourceUnavailableError') return 'unavailable';
  return 'error';
}

/** Núcleo compartilhado da coleta: tudo pelo porto recebido (obrigatório). `jobId` só para os logs (nulo no caminho D). */
export async function runSourceWith(code: string, opts: RunOptions, port: IngestClaimPort, jobId: string | null): Promise<RunResult | AlreadyConfirmed> {
  const source = await one<SourceRow>('SELECT * FROM market_sources WHERE code = $1', [code]);
  if (!source) throw notFound('Fonte não encontrada');
  const c: Counters = { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 };
  // Contadores do último lote confirmado (D-E3): a TX-F do caminho J grava só estes, como a do ciclo (D-H5-2). Lote desfeito ou
  // página não confirmada não entram, nem em `seen`/`rejected`, somados em `c` antes da TX2. O caminho D mantém `c` (sem ciclo).
  let confirmed: Counters = { ...c };

  if (!isRunnable(source)) {
    // Auditoria do bloqueio (SA §3.4; PR 4, H6): no caminho J, a unidade `ingest_blocked_audit` do porto, antes de
    // qualquer run; no D, o mesmo registro pelo corpo compartilhado. Um desfecho não confirmado chega como erro.
    await port.ingestBlockedAudit({ actorId: opts.actorId, action: 'market.ingest_blocked', entityType: 'market_source', entityId: source.id, data: { code, terms: source.terms_status, enabled: source.enabled } });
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
    const r = await claimRun(port, { sourceId: source.id, uploadId: opts.upload.id });
    if (r.kind === 'upload_not_claimable') throw new UploadNotClaimableError(opts.upload.id);
    if (r.kind === 'already_confirmed') throw new Error('guarda F-03 em feed de arquivo'); // impossível: o corpo só a aplica sem upload
    run = r.run; sourceAsOf = r.asOf;
  } else {
    await port.tx0(source.id);
    const r = await claimRun(port, { sourceId: source.id, uploadId: null });
    if (r.kind === 'already_confirmed') {
      logger.info({ event: 'market.ingest_already_confirmed', source: code, jobId }, 'coleta já confirmada por este job: nada a coletar (guarda F-03)');
      return { status: 'already_confirmed' };
    }
    if (r.kind === 'upload_not_claimable') throw new Error('upload na TX1 sem upload'); // impossível: o corpo só o devolve com upload
    run = r.run;
  }

  // Telemetria (S0): observação pura. Desligável por `telemetry: false` (usado para provar equivalência); nunca altera a coleta.
  const probe = opts.telemetry === false ? undefined : new RunProbe(run.started_at);
  let pagesDone = 0;
  // Grava as métricas ao final de qualquer desfecho confirmado; nunca lança (o porto trata o próprio erro).
  // PR 4, H6: no caminho J é a unidade `run_metrics` (transação própria, fora da TX3, com a posse do job — §3.3);
  // no D, o INSERT do mesmo corpo. Os valores são os que o `saveRunMetrics` sempre calculou da sonda.
  const record = async (outcome: RunOutcome, succeeded: boolean) => {
    if (!probe) return;
    try {
      await port.runMetrics({ runId: run.id, coverage: coverageOf(outcome, coverage), observedBefore: probe.observedBefore, matched: probe.matched,
        reappeared: probe.reappeared, created: probe.created, duplicates: probe.duplicates, gapBuckets: JSON.stringify(probe.gapBuckets()),
        pages: pagesDone, intervalSeconds: isFileFeed(source) ? null : source.ingest_interval_seconds, finishedCleanly: succeeded && !probe.degraded, schemeVersion: SCHEME_VERSION });
    }
    catch (e) { logger.warn({ runId: run.id, err: (e as Error).message.slice(0, 300) }, 'telemetria: falha inesperada (a coleta não foi afetada)'); }
  };
  // Etapa corrente: entra na mensagem da TX-F como sinal auxiliar de diagnóstico (TO10; texto livre, F-02 pendente)
  let stage = 'setup';

  /**
   * TX-F (SA §3.5; PR 4, H5): o único fechamento da run por exceção, abort, `shutdown` ou `lease_lost`, depois da TX1 e em
   * qualquer ponto (inclusive fora do laço de páginas, AF16). Pelo porto: CAS da run deste dono e fence do job; nunca toca o
   * upload nem as linhas brutas. Métricas só com a run fechada por esta TX-F (1 linha; D-H5-6). A exceção original segue.
   */
  const close = async (e: unknown) => {
    const txf = txfCodeFor(e, opts.signal);
    const ev = { source: code, runId: run.id, jobId, stage, err: (e as Error)?.name };
    const counters = isJobPort(port) ? { ...confirmed } : { ...c };
    if (txf === null) { logger.warn({ event: 'market.ingest_not_closed', ...ev }, 'run não fechada pela TX-F (TX3 sem posse ou indeterminada, ou porto fechado)'); return; }
    let r: TxfResult;
    try { r = await port.txf({ runId: run.id, code: txf, message: `${stage}: ${(e as Error)?.message ?? String(e)}`, counters }); }
    catch (x) { logger.warn({ event: 'market.ingest_not_closed', ...ev, cause: (x as Error)?.name }, 'TX-F não executada'); return; }
    logger.warn({ event: 'market.ingest_closed', ...ev, code: txf, result: r }, 'run fechada pela TX-F');
    if (r.kind === 'closed' && r.rows === 1) await record('stopped_early', false);
  };

  try {
    // Base ANTES da coleta (o `observedBefore` mais abaixo é calculado depois do laço e serve só à proteção de resposta vazia).
    stage = 'observed_before';
    if (probe) { try { probe.observedBefore = (await one<{ n: number }>("SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1 AND observed_status = 'observed'", [source.id]))!.n; } catch { /* fica nulo: desconhecido, não inventado */ } }

    // TX3 (SA §3.3): todo desfecho de negócio termina aqui. TX3 não confirmada lança e chega à TX-F (D-H5-4).
    const finalize = (o: Pick<Tx3Request, 'status' | 'complete' | 'errorCode' | 'errorMessage' | 'absences' | 'retry'>) => {
      stage = 'tx3';
      return port.tx3({ runId: run.id, counters: { ...c }, upload: opts.upload ? { id: opts.upload.id, ingested: o.status === 'succeeded' } : null, ...o });
    };

    stage = 'aliases';
    const aliases = await loadAliases();
    const maxPages = opts.maxPages ?? MAX_PAGES;
    let cursor: string | null = null; let pages = 0; let exhausted = false;
    // TX2 confirmada: só então os contadores e a telemetria do lote são aplicados (D-H4-2) e publicados no porto (D-H5-2)
    const apply = (r: Tx2Result) => {
      c.created += r.created; c.updated += r.updated; c.priceChanges += r.priceChanges;
      if (probe) for (const o of r.observations) { if (o.kind === 'new') probe.newListing(); else probe.existing(o.prior, o.available, o.at); }
      confirmed = { ...c };
      port.report({ ...confirmed });
    };
    try {
      while (pages < maxPages) {
        // `ctx.signal` antes de cada página (PR 4, H4): abort → nenhuma instrução nova (o lote em curso já foi desfeito pela TX2)
        stage = 'page';
        if (opts.signal?.aborted) throw new IngestAbortedError('page');
        stage = 'fetch';
        const page = await adapter.fetchPage(cursor);
        pages++; pagesDone = pages;
        stage = 'normalize';
        const valid = new Map<string, NormalizedListing>();
        for (const raw of page.items) {
          c.seen++;
          try { const n = normalizeCandidate(adapter.normalize(raw), aliases); if (valid.has(n.externalId)) probe?.duplicateInPage(); valid.set(n.externalId, n); }
          catch (e) { c.rejected++; logger.warn({ source: code, err: (e as Error).message.slice(0, 200) }, 'item rejeitado na normalização'); }
        }
        stage = 'tx2';
        apply(await port.tx2({ runId: run.id, sourceId: source.id, items: [...valid.values()], sourceAsOf }));
        cursor = page.nextCursor;
        if (cursor === null) { exhausted = true; break; }
      }
    } catch (e) {
      if (!(e instanceof RateLimitedError)) throw e;
      // TX3 (SA §3.5): run `partial`/`rate_limited`, upload `failed`, linhas apagadas e o retry só com o CAS da run
      await finalize({ status: 'partial', complete: false, errorCode: 'rate_limited', errorMessage: e.message, absences: null,
        retry: { type: 'market.ingest', payload: { source: code }, runAt: new Date(Date.now() + e.retryAfterSeconds * 1000), dedupKey: `market.ingest:${code}:retry` } });
      await record('stopped_early', false);
      return { runId: run.id, status: 'partial', complete: false, counters: c, requeued: true };
    }

    // Proteções contra "remoção em massa" por falha silenciosa da fonte.
    stage = 'observed_after';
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
  } catch (e) {
    await close(e);
    throw e;
  }
}
