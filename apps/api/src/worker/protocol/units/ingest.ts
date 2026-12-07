import { blockedAuditBody } from '../../bodies/blocked-audit.js';
import { releaseOrphanRunsForSource } from '../../bodies/run-orphans.js';
import { tx1Body } from '../../bodies/run-claim.js';
import { tx2Body } from '../../bodies/run-batch.js';
import { txfBody } from '../../bodies/run-close.js';
import { TX3_REREAD_SQL, isTx3Outcome, tx3Body } from '../../bodies/run-finalize.js';
import { runMetricsBody } from '../../bodies/run-metrics.js';
import {
  IngestAbortedError, IngestPortClosedError, IngestUnitError, LeaseLostError, RunFenceMissError, Tx3NotConfirmedError, TxDeadlineExceededError,
  abortCode, type BlockedAuditRequest, type JobIngestPort, type RunCounters, type RunMetricsRequest, type Tx0Outcome, type Tx1Request, type Tx1Result, type Tx2Request, type Tx2Result, type Tx3Request,
  type Tx3Result, type Tx3State, type TxfCode, type TxfRequest, type TxfResult,
} from '../../../shared/ingest-port.js';
import type { TimerHandle } from '../../../shared/clock.js';
import type { TxHandle } from '../../bodies/run-orphans.js';
import type { UnitTx } from '../envelope.js';
import type { UnitKind } from '../unit-kinds.js';
import { awaitChannelFree, execution, pause, type UnitDeps } from './common.js';
import type { BeatTarget } from './heartbeat.js';
import { unitLimits } from './timeouts.js';

/**
 * Unidades de dados do `market.ingest` no caminho J (SYSTEM_ARCHITECTURE §3.1, §3.3, §3.4, §5.4 e §9; PR 4, H2–H3),
 * no canal "unidade do job" (`job_unit`), com os timeouts da tabela da §3.4 (LT, ST, IT, CC; D4-6) pela abertura do
 * envoltório. Os corpos ficam no módulo de corpos (`bodies/`), compartilhados com o caminho D.
 * - TX0 e TX1: **uma execução cada** (§3.4). TX0 nunca lança (desfecho não confirmado → a coleta segue para a TX1);
 *   TX1 devolve ao handler o erro original do corpo, ou `IngestUnitError` nos demais desfechos não confirmados.
 * - TX2 (H4): orçamento próprio de **1 + 3** execuções por lote com a regra e a pausa da TX3 (D-H4-2), **sem**
 *   releitura: resultado desconhecido nunca é refeito (§3.4); prazo total BT e `ctx.signal` antes de cada instrução e
 *   de cada item (§3.2, §6.2; D-H4-4).
 * - TX3: orçamento próprio de **1 + 3** execuções (§3.4; D-H3-1), releitura NV9 no resultado desconhecido e no fence
 *   da run com 0 linhas (§3.3; errata D-H3-3), pausa da D4-7 (definitiva desde o H7, decisão D-H7-1).
 * - Métricas da run e auditoria do bloqueio (H6): **uma execução cada** (§3.4: não são unidades de nova tentativa).
 *   As métricas nunca lançam (§3.3: sem posse ou sem confirmação, nada é gravado); a auditoria segue a regra da TX1
 *   (o erro original do corpo, ou `IngestUnitError` nos demais desfechos não confirmados).
 *
 * O porto (`createIngestPort`) é o que o runtime injeta no `ctx` do handler (D4-8). Além das unidades, ele guarda o
 * **estado da TX3** e a unidade em voo, e pode ser **fechado** pelo ciclo antes da escrita final do job (D-H3-4).
 */
function spec<T>(d: UnitDeps, kind: UnitKind, body: (tx: UnitTx) => Promise<T>) {
  const lim = unitLimits(kind, d.params);
  return {
    kind,
    channel: lim.channel,
    timeouts: lim.timeouts,
    syncCommit: d.params.syncCommit,
    queryTimeoutMs: lim.queryTimeoutMs,
    acquireTimeoutMs: lim.acquireTimeoutMs,
    body,
  };
}

/** TX0: corpo da §8 restrito à fonte, em transação própria (só fontes não arquivo). Nunca lança. */
export async function runTx0(d: UnitDeps, t: BeatTarget, sourceId: string): Promise<Tx0Outcome> {
  const o = await d.envelope.run(spec(d, 'tx0', (tx) => releaseOrphanRunsForSource(tx, sourceId, d.params.recoveryGraceSeconds)));
  if (o.status === 'committed') return { kind: 'committed', ...o.value };
  const ex = execution(o);
  const sqlstate = ex.kind === 'error' ? ex.sqlstate : undefined;
  d.events('job.tx0_not_committed', 'warn', { job_id: t.jobId, source_id: sourceId, outcome: ex.kind, sqlstate, cause: 'cause' in ex ? String(ex.cause) : undefined });
  return sqlstate ? { kind: 'not_committed', outcome: ex.kind, sqlstate } : { kind: 'not_committed', outcome: ex.kind };
}

/** TX1 com os fences do caminho J e, em fonte não arquivo, a guarda F-03. */
export async function runTx1(d: UnitDeps, t: BeatTarget, req: Tx1Request): Promise<Tx1Result> {
  const o = await d.envelope.run(spec(d, 'tx1', (tx) => tx1Body(tx, {
    sourceId: req.sourceId, uploadId: req.uploadId, job: { id: t.jobId, token: t.token }, orphanGraceSeconds: d.params.recoveryGraceSeconds,
  })));
  if (o.status === 'committed') return o.value;
  if (o.status === 'body_failed' && !o.unknown) throw o.error;
  const ex = execution(o);
  throw new IngestUnitError('tx1', ex.kind, 'cause' in ex ? String(ex.cause) : undefined);
}

/* ------------------------------------------------------- métricas da run e auditoria do bloqueio (H6) */

/**
 * Métricas da run (SA §3.3): transação própria, fora da TX3; o corpo primeiro executa o fence (2) do job e só então
 * o `INSERT`. Uma execução (§3.4) e **nunca lança**: qualquer desfecho que não seja `committed` — inclusive sem
 * posse (o corpo devolve `false`, com o `COMMIT` confirmando nada) — deixa a run sem métrica, como a §3.3 manda.
 */
export async function runRunMetrics(d: UnitDeps, t: BeatTarget, req: RunMetricsRequest): Promise<boolean> {
  const o = await d.envelope.run(spec(d, 'run_metrics', (tx) => runMetricsBody(tx, { ...req, job: { id: t.jobId, token: t.token } })));
  if (o.status === 'committed') return o.value;
  const ex = execution(o);
  d.events('job.run_metrics_not_recorded', 'warn', { job_id: t.jobId, run_id: req.runId, outcome: ex.kind, cause: 'cause' in ex ? String(ex.cause) : undefined });
  return false;
}

/**
 * Auditoria `market.ingest_blocked` (SA §3.4): uma execução (§3.4), antes de qualquer run. Como a TX1: confirmado →
 * devolve; erro conhecido do corpo → o erro original; demais desfechos não confirmados → `IngestUnitError`.
 */
export async function runIngestBlockedAudit(d: UnitDeps, t: BeatTarget, req: BlockedAuditRequest): Promise<void> {
  const o = await d.envelope.run(spec(d, 'ingest_blocked_audit', (tx) => blockedAuditBody(tx, req)));
  if (o.status === 'committed') return;
  if (o.status === 'body_failed' && !o.unknown) throw o.error;
  const ex = execution(o);
  throw new IngestUnitError('ingest_blocked_audit', ex.kind, 'cause' in ex ? String(ex.cause) : undefined);
}

/* ------------------------------------------------------------------------------------------------------ TX3 */

/** Orçamento da TX3: 1 execução + até 3 novas (SA §3.4). */
export const TX3_MAX_EXECUTIONS = 4;
/** Erros contáveis com SQLSTATE (§3.4). `57014` e `TxDeadlineExceeded` não contam: prazo esgotado não melhora. */
const TX3_COUNTABLE_SQLSTATES = new Set(['40P01', '55P03']);
/** D4-7 (definitiva desde o H7, decisão D-H7-1): pausa_k = aleatório(0, base × 2^(k−1)), teto de 2 s. */
export const TX3_PAUSE_BASE_MS = 250;
export const TX3_PAUSE_CAP_MS = 2000;
export const tx3PauseMs = (k: number, random: () => number) => Math.floor(random() * Math.min(TX3_PAUSE_CAP_MS, TX3_PAUSE_BASE_MS * 2 ** (k - 1)));

export interface Tx3Options {
  /** `ctx.signal` do job: interrompe a pausa entre execuções (abort ou SIGTERM). */
  readonly signal?: AbortSignal;
  /** Aleatório da pausa (injetado nos testes). */
  readonly random?: () => number;
  /** BT em ms (prazo total da TX2 e da TX3; SA §6.2). Ausente: `DEFAULT_BATCH_TX_MAX_MS`. */
  readonly batchTxMaxMs?: number;
}

/** Desfecho da unidade TX3 com o orçamento e a releitura (`state` ≠ `none`). */
export interface Tx3Run {
  readonly state: Exclude<Tx3State, 'none'>;
  readonly via?: 'committed' | 'reread';
  readonly executions: number;
  readonly detail?: string;
}

function interruptiblePause(d: UnitDeps, ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let handle: TimerHandle | undefined;
    const onAbort = () => { if (handle) d.clock.timers.clearTimer(handle); resolve(false); };
    signal?.addEventListener('abort', onAbort, { once: true });
    handle = d.clock.timers.setTimer(ms, () => { signal?.removeEventListener('abort', onAbort); resolve(true); });
  });
}

/**
 * TX3 do caminho J. Regra (D-H3-1, sobre a SA §3.3–§3.4):
 * 1. espera o canal livre e executa;
 * 2. `COMMIT` confirmado → `confirmed`;
 * 3. `40P01`/`55P03`, ou falha de aquisição ou de abertura (nada enviado) → conta; nova execução depois da pausa;
 * 4. resultado desconhecido ou fence da run com 0 linhas → espera o canal livre → releitura só de leitura da própria
 *    unidade `tx3`, pelo envoltório (errata D-H3-3): (i) código exclusivo da TX3 com o mesmo token → `confirmed`;
 *    (ii) `running` → conta, nova execução; (iii) outro estado → `lost`; releitura não confirmada → `indeterminate`;
 * 5. fence do job com 0 linhas → `lost`; qualquer outro erro (inclusive `57014`) → `not_confirmed`, sem nova execução;
 * 6. orçamento esgotado, ou pausa interrompida por `ctx.signal` → `not_confirmed` (o resultado da última execução é
 *    conhecido: não confirmou).
 * Nenhuma escrita depois de `lost` ou `indeterminate`.
 */
export async function runTx3(d: UnitDeps, t: BeatTarget, req: Tx3Request, o: Tx3Options = {}): Promise<Tx3Run> {
  const lim = unitLimits('tx3', d.params);
  const random = o.random ?? Math.random;
  const btMs = o.batchTxMaxMs ?? DEFAULT_BATCH_TX_MAX_MS;
  for (let n = 1; ; n++) {
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    // BT (SA §6.2; PR 4, H5): antes de cada instrução do corpo, nunca do COMMIT (do envoltório) nem da releitura; o sinal não
    // interrompe a TX3 (só a pausa entre execuções)
    const g = txGuard(d, 'tx3', undefined, btMs);
    const outcome = await d.envelope.run(spec(d, 'tx3', (tx) => tx3Body(g.tx(tx), { ...req, job: { id: t.jobId, token: t.token } })));
    if (outcome.status === 'committed') return { state: 'confirmed', via: 'committed', executions: n };
    // prazo BT esgotado antes de uma instrução: ROLLBACK conhecido (nada enviado), sem releitura e sem nova execução (§3.4)
    if (outcome.status === 'body_failed' && !outcome.unknown && outcome.error instanceof TxDeadlineExceededError) {
      d.events('job.tx3_not_confirmed', 'warn', { job_id: t.jobId, run_id: req.runId, state: 'not_confirmed', executions: n, cause: 'deadline' });
      return { state: 'not_confirmed', executions: n, detail: 'deadline' };
    }
    const ex = execution(outcome);
    const fenceMiss = outcome.status === 'body_failed' && !outcome.unknown && outcome.error instanceof RunFenceMissError;
    if (outcome.status === 'body_failed' && !outcome.unknown && outcome.error instanceof LeaseLostError) {
      d.events('job.tx3_not_confirmed', 'warn', { job_id: t.jobId, run_id: req.runId, state: 'lost', executions: n, cause: 'job_fence' });
      return { state: 'lost', executions: n, detail: 'job_fence' };
    }
    let countable: boolean;
    if (ex.kind === 'unknown' || fenceMiss) {
      // NV9: relê sem lock, numa conexão nova, depois do canal livre (o COMMIT órfão já foi contido).
      { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
      const re = execution(await d.envelope.run(spec(d, 'tx3', async (tx) =>
        ((await tx.query(TX3_REREAD_SQL, [req.runId])).rows[0] ?? null) as { status: string; error_code: string | null; job_lease_token: string | null } | null)));
      if (re.kind !== 'committed') {
        d.events('job.tx3_not_confirmed', 'error', { job_id: t.jobId, run_id: req.runId, state: 'indeterminate', executions: n, cause: ex.kind === 'unknown' ? ex.cause : 'fence_miss' });
        return { state: 'indeterminate', executions: n, detail: 'reread_failed' };
      }
      const row = re.value;
      if (row && isTx3Outcome(row.status, row.error_code) && row.job_lease_token === t.token) {
        d.events('job.tx3_confirmed_by_reread', 'warn', { job_id: t.jobId, run_id: req.runId, executions: n });
        return { state: 'confirmed', via: 'reread', executions: n };
      }
      if (!row || row.status !== 'running') {
        d.events('job.tx3_not_confirmed', 'warn', { job_id: t.jobId, run_id: req.runId, state: 'lost', executions: n, cause: 'reread' });
        return { state: 'lost', executions: n, detail: 'reread' };
      }
      countable = true; // (ii)
    } else if (ex.kind === 'error') {
      // aquisição ou abertura falhas: nada foi enviado; contam uma execução, como nos demais orçamentos (§3.4)
      countable = ex.sqlstate === undefined ? /^(acquire_|open_group_)/.test(ex.cause) : TX3_COUNTABLE_SQLSTATES.has(ex.sqlstate);
    } else {
      countable = false; // rolled_back: a TX3 não pede ROLLBACK; por defesa, não confirmada
    }
    const detail = ex.kind === 'error' ? (ex.sqlstate ?? ex.cause) : ex.kind;
    if (!countable) {
      d.events('job.tx3_not_confirmed', 'warn', { job_id: t.jobId, run_id: req.runId, state: 'not_confirmed', executions: n, cause: detail });
      return { state: 'not_confirmed', executions: n, detail };
    }
    if (n >= TX3_MAX_EXECUTIONS) {
      d.events('job.tx3_not_confirmed', 'warn', { job_id: t.jobId, run_id: req.runId, state: 'not_confirmed', executions: n, cause: 'budget' });
      return { state: 'not_confirmed', executions: n, detail: 'budget' };
    }
    if (!(await interruptiblePause(d, tx3PauseMs(n, random), o.signal))) {
      d.events('job.tx3_not_confirmed', 'warn', { job_id: t.jobId, run_id: req.runId, state: 'not_confirmed', executions: n, cause: 'signal' });
      return { state: 'not_confirmed', executions: n, detail: 'signal' };
    }
  }
}

/* ------------------------------------------------------------------------------------------------------ TX2 */

/** Orçamento da TX2: 1 execução + até 3 novas, por lote (SA §3.4; D-H4-2: o mesmo da TX3). */
export const TX2_MAX_EXECUTIONS = 4;
/**
 * BT padrão em ms (`BATCH_TX_MAX_SECONDS`, DEPLOYMENT): o mesmo valor de `DEFAULT_WORKER_PROCESS_PARAMS.batchTxMaxSeconds`
 * (o protocolo não importa `params-env.ts`, regra NA; um teste confere a igualdade). O processo do worker passa o valor lido.
 */
export const DEFAULT_BATCH_TX_MAX_MS = 45_000;

/** Desfecho da TX2 sem confirmação, para os logs (`job.tx2_not_confirmed`). */
type Tx2Cause = 'lease_lost' | 'aborted' | 'deadline' | 'unknown' | 'budget' | 'error';

/**
 * Guarda da TX2 (§3.2, §6.2): antes de **cada** instrução do corpo e de cada item do lote, lança `IngestAbortedError`
 * com o `ctx.signal` abortado e `TxDeadlineExceededError` com o prazo BT, contado do início do corpo, esgotado. A
 * exceção desfaz o lote inteiro (ROLLBACK pelo envoltório); nenhuma instrução nova é enviada depois dela.
 */
function txGuard(d: UnitDeps, unit: 'tx2' | 'tx3', signal: AbortSignal | undefined, btMs: number): { tx: (inner: TxHandle) => TxHandle; check: () => void } {
  let deadline = Number.POSITIVE_INFINITY;
  const check = () => {
    if (signal?.aborted) throw new IngestAbortedError('batch');
    if (d.clock.time.now() >= deadline) throw new TxDeadlineExceededError(unit, btMs);
  };
  return {
    tx: (inner) => {
      deadline = d.clock.time.now() + btMs;
      return { query: (text, values) => { check(); return inner.query(text, values); } };
    },
    check,
  };
}

export interface IngestPortOptions extends Tx3Options {
  /** Encerramento pedido (SIGTERM): a TX-F tem uma única execução (SA §9, passo 5). */
  readonly stopping?: () => boolean;
}

/**
 * TX2 do caminho J. Regra (D-H4-2, sobre a SA §3.2–§3.4):
 * 1. `ctx.signal` abortado antes de uma execução → `IngestAbortedError` (nenhuma execução nova depois do abort);
 * 2. espera o canal livre e executa: fence (1)–(3) e o lote, com a guarda BT/sinal antes de cada instrução e item;
 * 3. `COMMIT` confirmado → devolve os incrementos e as observações;
 * 4. `LeaseLostError`, `IngestAbortedError` e `TxDeadlineExceededError` do corpo → lançados, sem nova execução;
 * 5. `40P01`/`55P03`, ou falha de aquisição ou de abertura (nada enviado) → conta; nova execução depois da pausa da
 *    D4-7 (interrompível pelo sinal: interrompida → `IngestAbortedError`);
 * 6. resultado desconhecido → `IngestUnitError('tx2', 'unknown')`, **sem** releitura e **sem** nova execução (§3.4: um
 *    lote eventualmente confirmado seria reaplicado com contadores errados);
 * 7. qualquer outro erro do corpo (inclusive `57014`) → o erro original, sem nova execução; orçamento esgotado →
 *    `IngestUnitError('tx2', 'budget')`.
 * Nenhum caso escreve na run: o destino do erro é decidido pelo módulo (D-H4-3).
 */
export async function runTx2(d: UnitDeps, t: BeatTarget, req: Tx2Request, o: IngestPortOptions = {}): Promise<Tx2Result> {
  const lim = unitLimits('tx2', d.params);
  const random = o.random ?? Math.random;
  const btMs = o.batchTxMaxMs ?? DEFAULT_BATCH_TX_MAX_MS;
  const notConfirmed = (n: number, cause: Tx2Cause, detail?: string) =>
    d.events('job.tx2_not_confirmed', cause === 'unknown' ? 'error' : 'warn', { job_id: t.jobId, run_id: req.runId, executions: n, cause, detail });
  for (let n = 1; ; n++) {
    if (o.signal?.aborted) { notConfirmed(n - 1, 'aborted', 'before_execution'); throw new IngestAbortedError('batch'); }
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    const g = txGuard(d, 'tx2', o.signal, btMs);
    const outcome = await d.envelope.run(spec(d, 'tx2', (tx) => tx2Body(g.tx(tx), { ...req, job: { id: t.jobId, token: t.token }, checkpoint: g.check })));
    if (outcome.status === 'committed') return outcome.value;
    if (outcome.status === 'body_failed' && !outcome.unknown) {
      const e = outcome.error;
      if (e instanceof LeaseLostError) { notConfirmed(n, 'lease_lost', e.fence); throw e; }
      if (e instanceof IngestAbortedError) { notConfirmed(n, 'aborted', e.where); throw e; }
      if (e instanceof TxDeadlineExceededError) { notConfirmed(n, 'deadline'); throw e; }
    }
    const ex = execution(outcome);
    if (ex.kind === 'unknown') { notConfirmed(n, 'unknown', ex.cause); throw new IngestUnitError('tx2', 'unknown', ex.cause); }
    const countable = ex.kind === 'error'
      && (ex.sqlstate === undefined ? /^(acquire_|open_group_)/.test(ex.cause) : TX3_COUNTABLE_SQLSTATES.has(ex.sqlstate));
    if (!countable) {
      notConfirmed(n, 'error', ex.kind === 'error' ? (ex.sqlstate ?? ex.cause) : ex.kind);
      if (outcome.status === 'body_failed') throw outcome.error;
      throw new IngestUnitError('tx2', ex.kind, ex.kind === 'error' ? (ex.sqlstate ?? ex.cause) : undefined);
    }
    const detail = ex.sqlstate ?? ex.cause;
    if (n >= TX2_MAX_EXECUTIONS) { notConfirmed(n, 'budget', detail); throw new IngestUnitError('tx2', 'budget', detail); }
    if (!(await interruptiblePause(d, tx3PauseMs(n, random), o.signal))) { notConfirmed(n, 'aborted', 'pause'); throw new IngestAbortedError('pause'); }
  }
}

/* ------------------------------------------------------------------------------------------------------ TX-F */

/** Orçamento da TX-F: 1 + 3 execuções (SA §3.4); no SIGTERM, uma (§9, passo 5). */
export const TXF_MAX_EXECUTIONS = 4;
/** Erros contáveis da TX-F com SQLSTATE (§3.4; `57014` conta só aqui, NA-12). */
const TXF_COUNTABLE_SQLSTATES = new Set(['40P01', '55P03', '57014']);

export interface TxfOptions {
  /** Uma única execução (SIGTERM). */
  readonly single: boolean;
  /** Aleatório da pausa D4-7 (injetado nos testes). */
  readonly random?: () => number;
  /**
   * Encerramento pedido (SIGTERM; D1): consultado antes de cada pausa e imediatamente antes de cada execução nova. Com ele
   * verdadeiro, nenhuma execução nova começa; a execução em curso termina normalmente.
   */
  readonly stopping?: () => boolean;
}

/**
 * TX-F do caminho J (SA §3.4, §3.5, §9). Regra:
 * 1. espera o canal livre e executa o corpo (CAS da run → fence do job);
 * 2. `COMMIT` confirmado → `closed` com as linhas do CAS (0 = a run já não era deste dono);
 * 3. fence do job com 0 linhas → `lost` (ROLLBACK; sem posse nada é escrito; sem nova execução);
 * 4. contam `40P01`, `55P03`, `57014`, falha de aquisição ou abertura e **resultado desconhecido** (nova execução direta, sem
 *    releitura: o CAS em `running` é idempotente e a nova execução devolve 0 se a anterior confirmou);
 * 5. orçamento esgotado, uma execução no SIGTERM ou erro não contável → `gave_up` (nada escrito; a run fica para a regra (a));
 * 6. a pausa entre execuções (D4-7) **não** é interrompida pelo sinal: a TX-F roda justamente depois do abort;
 * 7. encerramento (D1): uma TX-F iniciada antes do SIGTERM conclui a execução em curso, mas nenhuma execução nova começa
 *    depois do pedido (conferido antes da pausa e, sem `await` intermediário, logo antes de cada execução nova) →
 *    `gave_up` com `shutdown:<detalhe>`, nada escrito.
 */
export async function runTxf(d: UnitDeps, t: BeatTarget, req: TxfRequest, o: TxfOptions): Promise<TxfResult> {
  const lim = unitLimits('txf', d.params);
  const random = o.random ?? Math.random;
  const max = o.single ? 1 : TXF_MAX_EXECUTIONS;
  const ev = { job_id: t.jobId, run_id: req.runId, code: req.code, single: o.single };
  const stopped = (n: number, detail: string): TxfResult => {
    d.events('job.txf_not_confirmed', 'warn', { ...ev, executions: n, cause: `shutdown:${detail}` });
    return { kind: 'gave_up', detail: `shutdown:${detail}` };
  };
  let last = '';
  for (let n = 1; ; n++) {
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    // Linearização (D1): a leitura do encerramento e a reserva do canal por `envelope.run` ficam na mesma fatia síncrona,
    // sem nenhum `await` entre as duas; um SIGTERM durante a pausa ou a espera do canal impede a execução nova. A 1ª
    // execução é permitida (D-L1): é a única depois do sinal, como a TX-F `shutdown` do passo 5 da SA §9.
    if (n > 1 && o.stopping?.()) return stopped(n - 1, last);
    const outcome = await d.envelope.run(spec(d, 'txf', (tx) => txfBody(tx, { ...req, job: { id: t.jobId, token: t.token } })));
    if (outcome.status === 'committed') {
      d.events('job.txf_closed', outcome.value === 1 ? 'info' : 'warn', { ...ev, rows: outcome.value, executions: n });
      return { kind: 'closed', rows: outcome.value };
    }
    if (outcome.status === 'body_failed' && !outcome.unknown && outcome.error instanceof LeaseLostError) {
      d.events('job.txf_not_confirmed', 'warn', { ...ev, executions: n, cause: 'job_fence' });
      return { kind: 'lost' };
    }
    const ex = execution(outcome);
    const countable = ex.kind === 'unknown'
      || (ex.kind === 'error' && (ex.sqlstate === undefined ? /^(acquire_|open_group_)/.test(ex.cause) : TXF_COUNTABLE_SQLSTATES.has(ex.sqlstate)));
    const detail = ex.kind === 'error' ? (ex.sqlstate ?? ex.cause) : ex.kind === 'unknown' ? `unknown:${ex.cause}` : ex.kind;
    if (!countable || n >= max) {
      const cause = !countable ? detail : o.single ? `single:${detail}` : `budget:${detail}`;
      d.events('job.txf_not_confirmed', 'warn', { ...ev, executions: n, cause });
      return { kind: 'gave_up', detail: cause };
    }
    last = detail;
    if (o.stopping?.()) return stopped(n, detail);
    await pause(d.clock, tx3PauseMs(n, random));
  }
}

/* --------------------------------------------------------------------------------------------------- porto */

/** Controle do porto, só para o runtime (o handler recebe apenas `port`). */
export interface IngestPortControl {
  readonly port: JobIngestPort;
  /** Estado da TX3 desta posse (D-H3-4). */
  tx3State(): Tx3State;
  /** Fecha o porto: nenhuma unidade nova começa (recusa imediata, sem tocar o banco). */
  close(): void;
  /** Estado da TX-F desta posse (D-H5-1): a TX-F roda no máximo uma vez por posse (módulo ou ciclo, nunca os dois). */
  txfState(): TxfResult | 'none';
  /**
   * TX-F pelo ciclo (D-H5-1): só depois de `close()` e `settled()`, com uma run criada por esta posse, a TX3 em `none` ou
   * `not_confirmed` e nenhuma TX-F anterior; uma execução; contadores da última publicação do módulo (D-H5-2). Devolve
   * `skipped` quando não se aplica.
   */
  closeRun(code: TxfCode, message: string): Promise<TxfResult | { readonly kind: 'skipped'; readonly reason: string }>;
  /** Espera a unidade em voo terminar (nunca rejeita). */
  settled(): Promise<void>;
}

/** Porto do caminho J entregue ao handler pelo `ctx` (D4-8), com o estado da TX3 e a unidade em voo (D-H3-4). */
export function createIngestPort(d: UnitDeps, t: BeatTarget, o: IngestPortOptions = {}): IngestPortControl {
  let closed = false;
  let tx3: Tx3State = 'none';
  let inFlight: Promise<unknown> = Promise.resolve();
  let runId: string | null = null; // run criada pela TX1 desta posse
  let counters: RunCounters = { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 }; // última publicação (D-H5-2)
  let txf: TxfResult | 'none' = 'none';
  let txfRun: Promise<TxfResult> | null = null;
  /** Uma TX-F por posse: a segunda chamada recebe o desfecho da primeira (sem nova execução). */
  const runTxfOnce = (req: TxfRequest, single: boolean): Promise<TxfResult> => {
    if (!txfRun) txfRun = runTxf(d, t, req, { single, random: o.random, stopping: shuttingDown }).then((r) => { txf = r; return r; });
    return txfRun;
  };
  const shuttingDown = () => (o.signal?.aborted === true && abortCode(o.signal) === 'shutdown') || o.stopping?.() === true;
  const guarded = <R>(run: () => Promise<R>): Promise<R> => {
    if (closed) return Promise.reject(new IngestPortClosedError('closed'));
    if (tx3 === 'confirmed') return Promise.reject(new IngestPortClosedError('tx3_confirmed')); // nenhuma ingestão nova
    const p = run();
    inFlight = p.then(() => undefined, () => undefined);
    return p;
  };
  const port: JobIngestPort = Object.freeze({
    path: 'J' as const,
    jobId: t.jobId,
    tx0: (sourceId: string) => guarded(() => runTx0(d, t, sourceId)),
    tx1: (req: Tx1Request) => guarded(async () => {
      const r = await runTx1(d, t, req);
      if (r.kind === 'created') runId = r.run.id;
      return r;
    }),
    tx2: (req: Tx2Request) => guarded(() => runTx2(d, t, req, o)),
    tx3: (req: Tx3Request) => guarded(async (): Promise<Tx3Result> => {
      const r = await runTx3(d, t, req, o);
      tx3 = r.state; // gravado antes de devolver ao handler: exceção, abort ou SG vencido não o alteram
      if (r.state === 'confirmed') return { kind: 'confirmed', via: r.via ?? 'committed' };
      throw new Tx3NotConfirmedError(r.state, r.detail);
    }),
    // TX-F do módulo: nunca com a TX3 confirmada (recusa do `guarded`), indeterminada ou perdida (D-H5-4)
    txf: (req: TxfRequest) => {
      if (tx3 === 'indeterminate' || tx3 === 'lost') return Promise.reject(new IngestPortClosedError('tx3_unresolved'));
      return guarded(() => runTxfOnce(req, req.code === 'shutdown' || shuttingDown()));
    },
    // Métricas (H6): fora da TX3 por desenho (§3.3), portanto NÃO passam pelo `guarded` — que recusaria depois da
    // TX3 confirmada, que é exatamente quando elas são gravadas; a unidade em voo é registrada como nas demais,
    // para o `settled()` do ciclo a aguardar.
    runMetrics: (req: RunMetricsRequest) => {
      const p = runRunMetrics(d, t, req);
      inFlight = p.then(() => undefined, () => undefined);
      return p;
    },
    // Auditoria do bloqueio (H6): antes de qualquer run, com o porto aberto — pelo `guarded`, como a TX0 e a TX1.
    ingestBlockedAudit: (req: BlockedAuditRequest) => guarded(() => runIngestBlockedAudit(d, t, req)),
    report: (c: RunCounters) => { counters = { ...c }; },
  });
  return {
    port,
    tx3State: () => tx3,
    close: () => { closed = true; },
    settled: () => inFlight.then(() => undefined),
    txfState: () => txf,
    closeRun: async (code, message) => {
      if (!closed) return { kind: 'skipped', reason: 'port_open' };
      await inFlight; // nenhuma unidade em voo pode confirmar depois da decisão
      if (runId === null) return { kind: 'skipped', reason: 'no_run' };
      if (tx3 !== 'none' && tx3 !== 'not_confirmed') return { kind: 'skipped', reason: `tx3_${tx3}` };
      if (txfRun) return { kind: 'skipped', reason: 'txf_done' };
      return runTxfOnce({ runId, code, message, counters }, true);
    },
  };
}
