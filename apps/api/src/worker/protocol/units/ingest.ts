import { releaseOrphanRunsForSource } from '../../bodies/run-orphans.js';
import { tx1Body } from '../../bodies/run-claim.js';
import { TX3_REREAD_SQL, isTx3Outcome, tx3Body } from '../../bodies/run-finalize.js';
import {
  IngestPortClosedError, IngestUnitError, LeaseLostError, RunFenceMissError, Tx3NotConfirmedError,
  type JobIngestPort, type Tx0Outcome, type Tx1Request, type Tx1Result, type Tx3Request, type Tx3Result, type Tx3State,
} from '../../../shared/ingest-port.js';
import type { TimerHandle } from '../../../shared/clock.js';
import type { UnitTx } from '../envelope.js';
import type { UnitKind } from '../unit-kinds.js';
import { awaitChannelFree, execution, type UnitDeps } from './common.js';
import type { BeatTarget } from './heartbeat.js';
import { unitLimits } from './timeouts.js';

/**
 * Unidades de dados do `market.ingest` no caminho J (SYSTEM_ARCHITECTURE §3.1, §3.3, §3.4, §5.4 e §9; PR 4, H2–H3),
 * no canal "unidade do job" (`job_unit`), com os timeouts da tabela da §3.4 (LT, ST, IT, CC; D4-6) pela abertura do
 * envoltório. Os corpos ficam no módulo de corpos (`bodies/`), compartilhados com o caminho D.
 * - TX0 e TX1: **uma execução cada** (§3.4). TX0 nunca lança (desfecho não confirmado → a coleta segue para a TX1);
 *   TX1 devolve ao handler o erro original do corpo, ou `IngestUnitError` nos demais desfechos não confirmados.
 * - TX3: orçamento próprio de **1 + 3** execuções (§3.4; D-H3-1), releitura NV9 no resultado desconhecido e no fence
 *   da run com 0 linhas (§3.3; errata D-H3-3), pausa provisória da D4-7 (até o H6).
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

/* ------------------------------------------------------------------------------------------------------ TX3 */

/** Orçamento da TX3: 1 execução + até 3 novas (SA §3.4). */
export const TX3_MAX_EXECUTIONS = 4;
/** Erros contáveis com SQLSTATE (§3.4). `57014` e `TxDeadlineExceeded` não contam: prazo esgotado não melhora. */
const TX3_COUNTABLE_SQLSTATES = new Set(['40P01', '55P03']);
/** D4-7 (provisória até o H6): pausa_k = aleatório(0, base × 2^(k−1)), teto de 2 s. */
export const TX3_PAUSE_BASE_MS = 250;
export const TX3_PAUSE_CAP_MS = 2000;
export const tx3PauseMs = (k: number, random: () => number) => Math.floor(random() * Math.min(TX3_PAUSE_CAP_MS, TX3_PAUSE_BASE_MS * 2 ** (k - 1)));

export interface Tx3Options {
  /** `ctx.signal` do job: interrompe a pausa entre execuções (abort ou SIGTERM). */
  readonly signal?: AbortSignal;
  /** Aleatório da pausa (injetado nos testes). */
  readonly random?: () => number;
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
  for (let n = 1; ; n++) {
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    const outcome = await d.envelope.run(spec(d, 'tx3', (tx) => tx3Body(tx, { ...req, job: { id: t.jobId, token: t.token } })));
    if (outcome.status === 'committed') return { state: 'confirmed', via: 'committed', executions: n };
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

/* --------------------------------------------------------------------------------------------------- porto */

/** Controle do porto, só para o runtime (o handler recebe apenas `port`). */
export interface IngestPortControl {
  readonly port: JobIngestPort;
  /** Estado da TX3 desta posse (D-H3-4). */
  tx3State(): Tx3State;
  /** Fecha o porto: nenhuma unidade nova começa (recusa imediata, sem tocar o banco). */
  close(): void;
  /** Espera a unidade em voo terminar (nunca rejeita). */
  settled(): Promise<void>;
}

/** Porto do caminho J entregue ao handler pelo `ctx` (D4-8), com o estado da TX3 e a unidade em voo (D-H3-4). */
export function createIngestPort(d: UnitDeps, t: BeatTarget, o: Tx3Options = {}): IngestPortControl {
  let closed = false;
  let tx3: Tx3State = 'none';
  let inFlight: Promise<unknown> = Promise.resolve();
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
    tx1: (req: Tx1Request) => guarded(() => runTx1(d, t, req)),
    tx3: (req: Tx3Request) => guarded(async (): Promise<Tx3Result> => {
      const r = await runTx3(d, t, req, o);
      tx3 = r.state; // gravado antes de devolver ao handler: exceção, abort ou SG vencido não o alteram
      if (r.state === 'confirmed') return { kind: 'confirmed', via: r.via ?? 'committed' };
      throw new Tx3NotConfirmedError(r.state, r.detail);
    }),
  });
  return {
    port,
    tx3State: () => tx3,
    close: () => { closed = true; },
    settled: () => inFlight.then(() => undefined),
  };
}
