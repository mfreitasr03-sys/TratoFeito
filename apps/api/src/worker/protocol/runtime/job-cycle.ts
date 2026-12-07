import { JobAbortReason, type JobIngestPort } from '../../../shared/ingest-port.js';
import { runInProtocolContext } from '../context.js';
import type { HeartbeatConnection } from '../dedicated-client.js';
import type { ClaimedJob } from '../units/claim.js';
import { pause, type UnitDeps } from '../units/common.js';
import { runHeartbeat, type BeatTarget } from '../units/heartbeat.js';
import { createIngestPort } from '../units/ingest.js';
import type { GracefulSlot } from '../units/prestart-graceful.js';
import { runRevoke, type RevokeResult } from '../units/revoke.js';

/**
 * Ciclo de posse de um job reivindicado (SYSTEM_ARCHITECTURE §5 e §9, "Heartbeat no caminho normal"; PR 2c-2, F1):
 *
 * 1. batimento inicial, repetido (pausa de HBL, `query_timeout` QT_HB) até confirmar ou até h + SF (h do claim); em
 *    h + SF um timer destrói a conexão dedicada mesmo com batimento em voo (`envelope.abortLocal('heartbeat')`);
 *    0 linhas → nada executa; sem confirmação no prazo → devolução antes do início pela tarefa graceful (vaga única),
 *    sem esperar por ela;
 * 2. só então o `payload` é interpretado (o claim devolve `payload::text`, V368-03);
 * 3. o handler roda fora do protocolo (`handler_outside`) com `ctx = { jobId, attempt, signal, ingest }`; `ingest` é o
 *    porto das unidades de dados do caminho J (TX0 e TX1 desde o PR 4, H2; D4-8), ligado ao token desta posse;
 * 4. durante o handler, o heartbeat regular é do `HeartbeatDriver` (timer encadeado e auto-fence por SF); com 0 linhas
 *    ou com o auto-fence, `signal` é abortado e nenhuma escrita de estado do job é feita a partir daí;
 * 5. ao fim do handler: o driver para e o batimento em voo é aguardado; posse perdida → sem escrita final; senão,
 *    revogação (conclusão ou falha), com o orçamento de 3 execuções da unidade.
 *
 * **SIGTERM (PR 3, G4; SA §9, ordem fixa; regra de encerramento da §5.4):** com o encerramento pedido durante o
 * handler, `ctx.signal` é abortado (passo 2), o heartbeat regular continua (passo 3) e o handler é esperado por até SG
 * (passo 4; o passo 5, TX-F, é do PR 4). Depois, o driver para e o batimento em voo é aguardado (passo 6) e vem uma
 * única escrita final (passo 7): **handler retornou → conclusão** (mesmo com o SIGTERM; nunca liberação); **handler
 * interrompido** (lançou depois do pedido, ou não retornou em SG) → **liberação graceful com `attempts − 1`**. Um
 * handler que não retornou continua em segundo plano e o resultado dele é ignorado. Pedido depois do batimento inicial
 * confirmado e antes de o handler começar → liberação graceful, sem executar o handler.
 *
 * Nada aqui abre transação nem importa `pg`/`db/pool.js` (S2, S3): as unidades rodam pelo envoltório.
 */

/** Contexto entregue ao handler. `signal` nasce no PR 2; só o código do PR 4 o verifica (SA §9, janela PR 2 → PR 4). */
export interface JobContext {
  readonly jobId: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
  /** Porto das unidades de dados do caminho J (PR 4, H2: TX0 e TX1). O token fica dentro do porto. */
  readonly ingest: JobIngestPort;
}
export type RuntimeHandler = (payload: any, ctx: JobContext) => Promise<void>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type HandlerLookup = (type: string) => RuntimeHandler | undefined;

/** Sessão do heartbeat regular de um job. `stop()` para o timer e espera o batimento em voo (SA §9, passo 2). */
export interface HeartbeatSession {
  stop(): Promise<{ readonly lost: boolean }>;
}
/** Fonte do heartbeat regular. Em produção, `ChainedHeartbeat` (`heartbeat-timer.ts`): timer encadeado e auto-fence. */
export interface HeartbeatDriver {
  start(target: BeatTarget & { readonly h: number }, onLost: () => void): HeartbeatSession;
}

export interface CycleDeps extends UnitDeps {
  readonly heartbeat: HeartbeatConnection;
  readonly handlers: HandlerLookup;
  readonly graceful: GracefulSlot;
  readonly driver: HeartbeatDriver;
  /**
   * Encerramento pedido (PR 2c-2, F4; adendo do PR 2c, §4): com o batimento inicial ainda não confirmado, o claim é
   * devolvido sem executar pela liberação graceful de uma execução; a revogação final tem uma execução.
   */
  readonly stopping?: () => boolean;
  /** Aleatório da pausa entre execuções da TX3 (D4-7, definitiva desde o H7; injetado nos testes). Padrão: `Math.random`. */
  readonly tx3Random?: () => number;
  /** BT em ms: prazo total de cada TX2 (PR 4, H4; D-H4-4). Ausente: o padrão de `units/ingest.ts` (45 s). */
  readonly batchTxMaxMs?: number;
  /** Pedido de encerramento (PR 3, G4): `signal` abortado no SIGTERM; `graceMs` = SG em ms. */
  readonly shutdown?: ShutdownRequest;
}

export interface ShutdownRequest {
  readonly signal: AbortSignal;
  readonly graceMs: number;
}

export type CycleResult =
  /** O handler não começou: posse perdida no batimento inicial, ou batimento inicial não confirmado até h + SF. */
  | { readonly kind: 'not_started'; readonly reason: 'lost' | 'graceful' | 'graceful_busy' | 'shutdown' }
  | { readonly kind: 'completed'; readonly revoke: RevokeResult }
  | { readonly kind: 'failed'; readonly error: string; readonly revoke: RevokeResult }
  /** Encerramento com o handler interrompido (lançou depois do pedido, não retornou em SG, ou nem começou). */
  | { readonly kind: 'released'; readonly reason: 'aborted' | 'grace_expired' | 'not_started'; readonly revoke: RevokeResult }
  /** Posse perdida durante o handler (batimento ou TX3): nenhuma escrita final. */
  | { readonly kind: 'lost' }
  /** TX3 com resultado desconhecido e releitura impossível (SA §5.4, regra C): nenhuma escrita final; o lease vence. */
  | { readonly kind: 'indeterminate' };

export async function runJobCycle(d: CycleDeps, job: ClaimedJob, h: number): Promise<CycleResult> {
  const target: BeatTarget = { jobId: job.id, token: job.lease_token };
  const ev = { job_id: job.id, job_type: job.type, attempt: job.attempts };

  // 1. batimento inicial
  const deadline = h + d.params.selfFenceSeconds * 1000;
  let hu = h;
  let renewedAt: number;
  let expired = false;
  let beating = false;
  const sf = d.clock.timers.setTimer(Math.max(0, deadline - d.clock.time.now()), () => {
    expired = true;
    if (beating) d.envelope.abortLocal('heartbeat');
  });
  try {
    if (d.stopping?.()) return await shutdownReturn(d, job, h, ev);
    for (;;) {
      beating = true;
      const r = await runHeartbeat(d, d.heartbeat, target, 'initial').finally(() => { beating = false; });
      if (r.kind === 'renewed') { renewedAt = r.h; break; }
      if (r.kind === 'lost') {
        d.events('job.not_started', 'warn', { ...ev, reason: 'lost' });
        return { kind: 'not_started', reason: 'lost' };
      }
      if (r.h) hu = r.h;
      if (d.stopping?.()) return await shutdownReturn(d, job, hu, ev);
      if (expired || d.clock.time.now() + d.params.heartbeatLockTimeoutMs >= deadline) return startGraceful(d, job, hu, ev);
      await pause(d.clock, d.params.heartbeatLockTimeoutMs);
      if (expired) return startGraceful(d, job, hu, ev);
    }
  } finally {
    d.clock.timers.clearTimer(sf);
  }

  // pedido de encerramento entre o batimento inicial confirmado e o início do handler: liberação sem executar
  if (d.shutdown?.signal.aborted) {
    d.events('job.shutdown_released', 'warn', { ...ev, reason: 'not_started' });
    return { kind: 'released', reason: 'not_started', revoke: await runRevoke(d, 'graceful', target, { executions: 1 }) };
  }

  // 2.–3. payload só agora; handler fora do protocolo
  const ac = new AbortController();
  let lost = false;
  // D-H5-3: motivo tipado do abort; o primeiro vale (um abort posterior não troca a causa terminal)
  const session = d.driver.start({ ...target, h: renewedAt }, () => { lost = true; ac.abort(new JobAbortReason('lease_lost')); });
  // porto do caminho J desta posse: unidades de dados, estado da TX3 e unidade em voo (D4-8; D-H3-4)
  const ingest = createIngestPort(d, target, { signal: ac.signal, random: d.tx3Random, batchTxMaxMs: d.batchTxMaxMs, stopping: d.stopping });
  type Settled = { readonly k: 'returned' } | { readonly k: 'threw'; readonly e: unknown } | { readonly k: 'grace_expired' };
  let shutdownDuring = false;
  let graceTimer: ReturnType<CycleDeps['clock']['timers']['setTimer']> | undefined;
  let graceResolve: ((s: Settled) => void) | undefined;
  const grace = new Promise<Settled>((r) => { graceResolve = r; });
  const onShutdown = () => {
    shutdownDuring = true;
    ac.abort(new JobAbortReason('shutdown')); // passo 2
    graceTimer = d.clock.timers.setTimer(d.shutdown!.graceMs, () => graceResolve!({ k: 'grace_expired' })); // passo 4
  };
  d.shutdown?.signal.addEventListener('abort', onShutdown, { once: true });
  const handlerRun: Promise<Settled> = (async () => {
    const handler = d.handlers(job.type);
    if (!handler) throw new Error(`sem handler para o job "${job.type}"`);
    const payload: unknown = JSON.parse(job.payload_text);
    d.events('job.started', 'info', ev);
    await runInProtocolContext({ kind: 'handler_outside' }, () => handler(payload, { jobId: job.id, attempt: job.attempts, signal: ac.signal, ingest: ingest.port }));
  })().then((): Settled => ({ k: 'returned' }), (e: unknown): Settled => ({ k: 'threw', e }));
  const settled = await Promise.race([handlerRun, grace]);
  d.shutdown?.signal.removeEventListener('abort', onShutdown);
  if (graceTimer !== undefined) d.clock.timers.clearTimer(graceTimer);

  // D-H3-4: porto fechado (nenhuma unidade nova) e unidade em voo aguardada antes da decisão final. Com SG vencido, a
  // espera usa a parcela que seria da TX-F; o limite total continua o timer T (SA §9), que encerra sem novas escritas.
  ingest.close();
  await ingest.settled();
  // §9 passo 5 pelo ciclo (D-H5-1): SG vencido com o handler preso fora de uma unidade. Só depois do porto fechado e da unidade
  // em voo aguardada; o porto confere a TX3 (só `none`/`not_confirmed`), a run desta posse e a TX-F única (a do módulo, se houve,
  // vale). Nunca com a posse perdida. Uma execução; contadores da última publicação do módulo (D-H5-2). Antes de parar o batimento.
  if (shutdownDuring && settled.k === 'grace_expired' && !lost) {
    const r = await ingest.closeRun('shutdown', 'ciclo: SG vencido com o handler em curso');
    d.events('job.txf_by_cycle', r.kind === 'closed' ? 'warn' : 'info', { ...ev, result: r.kind, ...('rows' in r ? { rows: r.rows } : {}), ...('reason' in r ? { reason: r.reason } : {}) });
  }
  // 5./6. driver parado e batimento em voo aguardado antes de qualquer escrita final
  if ((await session.stop()).lost) lost = true;
  const tx3 = ingest.tx3State();
  if (lost || tx3 === 'lost') {
    d.events('job.lease_lost', 'warn', { ...ev, ...(tx3 === 'lost' ? { tx3 } : {}) });
    return { kind: 'lost' };
  }
  // regra C (SA §5.4): resultado desconhecido da TX3 sem releitura possível → nenhuma escrita (nem conclusão, nem liberação)
  if (tx3 === 'indeterminate') {
    d.events('job.tx3_indeterminate', 'error', ev);
    return { kind: 'indeterminate' };
  }
  const budget = d.stopping?.() ? { executions: 1 } : {}; // no encerramento, uma execução (SA §9, passo 7)
  // regra A (SA §5.4): TX3 confirmada → conclusão, mesmo com SIGTERM, exceção depois dela ou SG vencido; nunca liberação
  if (tx3 === 'confirmed') {
    if (settled.k !== 'returned' || shutdownDuring) d.events('job.tx3_confirmed_completion', 'warn', { ...ev, settled: settled.k, shutdown: shutdownDuring });
    return { kind: 'completed', revoke: await runRevoke(d, 'complete', target, budget) };
  }
  // 7. regra de encerramento: handler retornou → conclusão; interrompido no encerramento → liberação com attempts − 1
  if (shutdownDuring && settled.k !== 'returned') {
    const reason = settled.k === 'grace_expired' ? 'grace_expired' : 'aborted';
    d.events('job.shutdown_released', 'warn', { ...ev, reason });
    return { kind: 'released', reason, revoke: await runRevoke(d, 'graceful', target, { executions: 1 }) };
  }
  if (settled.k === 'returned') return { kind: 'completed', revoke: await runRevoke(d, 'complete', target, budget) };
  const failure = (settled as { e: unknown }).e;
  const error = failure instanceof Error ? failure.message : String(failure);
  d.events('job.failed', 'error', { ...ev, error: error.slice(0, 200) });
  return { kind: 'failed', error, revoke: await runRevoke(d, 'fail', { ...target, error }, budget) };
}

/** Encerramento com o batimento inicial não confirmado: devolução graceful de uma execução, esperada pelo ciclo. */
async function shutdownReturn(d: CycleDeps, job: ClaimedJob, hu: number, ev: Record<string, string | number>): Promise<CycleResult> {
  const task = d.graceful.start({ jobId: job.id, token: job.lease_token, jobType: job.type, hu }, { executions: 1 });
  if (task === 'busy') {
    d.events('job.not_started', 'warn', { ...ev, reason: 'graceful_busy' });
    return { kind: 'not_started', reason: 'graceful_busy' };
  }
  d.events('job.not_started', 'warn', { ...ev, reason: 'shutdown' });
  await task.catch((e: unknown) => { d.events('job.graceful_error', 'error', { ...ev, error: (e as Error)?.name ?? 'erro' }); });
  return { kind: 'not_started', reason: 'shutdown' };
}

function startGraceful(d: CycleDeps, job: ClaimedJob, hu: number, ev: Record<string, string | number>): CycleResult {
  const task = d.graceful.start({ jobId: job.id, token: job.lease_token, jobType: job.type, hu });
  if (task === 'busy') {
    d.events('job.not_started', 'warn', { ...ev, reason: 'graceful_busy' });
    return { kind: 'not_started', reason: 'graceful_busy' };
  }
  // o laço de claims nunca espera a tarefa graceful (TL7; V3612-09)
  task.catch((e: unknown) => { d.events('job.graceful_error', 'error', { ...ev, error: (e as Error)?.name ?? 'erro' }); });
  d.events('job.not_started', 'warn', { ...ev, reason: 'graceful' });
  return { kind: 'not_started', reason: 'graceful' };
}
