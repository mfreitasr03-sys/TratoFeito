/**
 * Caminho D da ingestão (SYSTEM_ARCHITECTURE §1, D-4; S0.2 PR 4, H4, decisão D-S5): os pontos de entrada **sem `ctx`**, só
 * para testes (`apps/api/tests/`) e scripts autorizados (`apps/api/scripts/`). **Nenhum módulo de `src/` importa este
 * arquivo** nem o alcança por cadeia de importação, reexportação, importação dinâmica, `require` ou referência por texto
 * (verificação estática S5 em `tests/s02-static.test.ts`). O worker usa só o caminho J (`runSourceForJob`,
 * `ingestPartnerFeedForJob`), com o porto do `ctx` (TJD1).
 *
 * O porto D implementa o mesmo contrato do J (`IngestClaimPort`) com o `withTransaction` de `db/pool.ts` (BEGIN simples, sem
 * `SET LOCAL`), sobre os mesmos corpos do módulo `src/worker/bodies/`; a run nasce com `job_id`/token nulos. Uma execução por
 * unidade, sem orçamento, sem releitura e sem prazo BT (são do protocolo), inclusive a TX-F.
 */
import { withTransaction } from '../../db/pool.js';
import { blockedAuditBody } from '../../worker/bodies/blocked-audit.js';
import { tx1Body } from '../../worker/bodies/run-claim.js';
import { tx2Body } from '../../worker/bodies/run-batch.js';
import { tx3Body } from '../../worker/bodies/run-finalize.js';
import { txfBody } from '../../worker/bodies/run-close.js';
import { runMetricsBody } from '../../worker/bodies/run-metrics.js';
import { releaseOrphanRunsForSource } from '../../worker/bodies/run-orphans.js';
import type { BlockedAuditRequest, IngestClaimPort, RunMetricsRequest, Tx0Outcome, Tx1Request, Tx1Result, Tx2Request, Tx2Result, Tx3Request, Tx3Result, TxfRequest, TxfResult } from '../../shared/ingest-port.js';
import { logger } from '../../shared/logger.js';
import { claimRun, runSourceWith, type FeedClaim, type RunOptions, type RunResult, type SourceRow } from './ingestion.service.js';
import { ingestPartnerFeedWith } from './partner-feed.service.js';

/**
 * G do caminho D (testes e scripts, sem worker): a graça da regra (a) da §8 aplicada às runs do caminho J vistas como dados. É o
 * padrão do DEPLOYMENT (`JOB_RECOVERY_GRACE_SECONDS`); o teste do H2 confere a igualdade com o padrão do protocolo.
 */
export const DIRECT_PATH_ORPHAN_GRACE_SECONDS = 30;

/** Porto do caminho D (SA §1, D-4): TX0–TX3, TX-F, métricas e auditoria do bloqueio pelo `withTransaction`, com os corpos compartilhados e o `PoolClient` como `TxHandle`. */
export const DIRECT_PATH: IngestClaimPort = Object.freeze({
  tx0: async (sourceId: string): Promise<Tx0Outcome> =>
    ({ kind: 'committed' as const, ...(await withTransaction((db) => releaseOrphanRunsForSource(db, sourceId, DIRECT_PATH_ORPHAN_GRACE_SECONDS))) }),
  tx1: (req: Tx1Request): Promise<Tx1Result> =>
    withTransaction((db) => tx1Body(db, { ...req, job: null, orphanGraceSeconds: DIRECT_PATH_ORPHAN_GRACE_SECONDS })),
  // TX2 do caminho D: fence `job_id IS NULL` e o lote, uma execução; erro = ROLLBACK do lote e o erro original
  tx2: (req: Tx2Request): Promise<Tx2Result> => withTransaction((db) => tx2Body(db, { ...req, job: null })),
  // TX3 do caminho D: uma execução, sem releitura (a releitura NV9 é do protocolo); erro = ROLLBACK de tudo e o erro original
  tx3: async (req: Tx3Request): Promise<Tx3Result> => {
    await withTransaction((db) => tx3Body(db, { ...req, job: null }));
    return { kind: 'confirmed', via: 'committed' };
  },
  // TX-F do caminho D (SA §3.5): CAS `job_id IS NULL`, uma execução; erro = ROLLBACK e nada escrito (devolvido, não lançado)
  txf: async (req: TxfRequest): Promise<TxfResult> => {
    try {
      return { kind: 'closed', rows: await withTransaction((db) => txfBody(db, { ...req, job: null })) };
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      return { kind: 'gave_up', detail: typeof code === 'string' ? code : (e as Error)?.name ?? 'erro' };
    }
  },
  // Métricas do caminho D (SA §3.3; PR 4, H6): só o INSERT do corpo, sem fence (não há job); nunca lança, como o
  // `saveRunMetrics` de sempre — falha vira log e devolve `false`.
  runMetrics: async (req: RunMetricsRequest): Promise<boolean> => {
    try { return await withTransaction((db) => runMetricsBody(db, { ...req, job: null })); }
    catch (e) { logger.warn({ runId: req.runId, err: (e as Error).message.slice(0, 300) }, 'telemetria: falha ao gravar métricas da coleta (a coleta não foi afetada)'); return false; }
  },
  // Auditoria do bloqueio no caminho D (SA §3.4; PR 4, H6): o mesmo INSERT do `audit()` de sempre, pelo corpo
  // compartilhado; o erro propaga, como o `audit()` propaga hoje.
  ingestBlockedAudit: async (req: BlockedAuditRequest): Promise<void> => { await withTransaction((db) => blockedAuditBody(db, req)); },
  report: () => undefined, // sem ciclo no caminho D
});

/**
 * Uma coleta completa de uma fonte pelo caminho D (as garantias são as do núcleo, `runSourceWith`). Só testes e scripts.
 */
export async function runSource(code: string, opts: RunOptions = {}): Promise<RunResult> {
  const r = await runSourceWith(code, opts, DIRECT_PATH, null);
  if (r.status === 'already_confirmed') throw new Error('guarda F-03 no caminho D'); // impossível: a guarda é só do caminho J
  return r;
}

/**
 * Reivindica o upload e cria a execução NA MESMA transação (a TX1 do feed de arquivo), sob o bloqueio da fonte: não há janela entre
 * verificar "sem execução ativa" e inserir a nova execução `running`. O `as_of` vem EXCLUSIVAMENTE do registro do upload reivindicado.
 * Upload que já não está `ready` (substituído) → null, sem criar execução, com a limpeza da mesma transação confirmada. Execução
 * ativa → 409 (o índice parcial único continua como segunda defesa). Caminho D.
 */
export async function claimFeedRun(source: Pick<SourceRow, 'id'>, uploadId: string): Promise<FeedClaim | null> {
  const r = await claimRun(DIRECT_PATH, { sourceId: source.id, uploadId });
  if (r.kind === 'upload_not_claimable') return null;
  if (r.kind === 'already_confirmed') throw new Error('guarda F-03 no caminho D'); // impossível: a guarda é só do caminho J
  return { run: r.run, asOf: r.asOf, regressive: r.regressive, priorReference: r.priorReference };
}

/**
 * Processa o arquivo pendente de um parceiro pelo pipeline comum, pelo caminho D. Cada arquivo é processado UMA vez (regras de
 * `ingestPartnerFeedWith`). Só testes e scripts; o worker usa `ingestPartnerFeedForJob`.
 */
export function ingestPartnerFeed(code: string) {
  return ingestPartnerFeedWith(code, (c, o) => runSource(c, o));
}
