import { UnitRollback } from '../envelope.js';
import { BACKOFF_BASE_SECONDS, PRESTART_RETURN_LIMIT } from '../params.js';
import { PRESTART_EVIDENCE_SQL, PRESTART_RETURN_SQL, REREAD_SQL, REVOKE_SELECT_SQL } from './sql.js';
import { awaitChannelFree, execution, pause, rows, type UnitDeps } from './common.js';
import { unitLimits } from './timeouts.js';

export interface GracefulTarget {
  readonly jobId: string;
  readonly token: string;
  readonly jobType?: string;
  /** h_u: envio do `UPDATE` do último batimento inicial tentado (relógio do worker), base do prazo máximo. */
  readonly hu: number;
}

export type GracefulResult =
  | { readonly kind: 'returned'; readonly status: 'queued' | 'dead'; readonly prestartReturns: number; readonly executions: number }
  /** 0 linhas: o token já não é o do claim (a recuperação agiu ou outro worker reivindicou). */
  | { readonly kind: 'not_ours'; readonly executions: number }
  /** Prazo, 3 `ERROR` seguidos ou releitura que mostra o job fora do claim: nenhuma escrita a mais. */
  | { readonly kind: 'stopped'; readonly reason: 'deadline' | 'executions' | 'errors' | 'reread' | 'reread_failed'; readonly executions: number };

export const GRACEFUL_CAUSE = 'batimento inicial não confirmado; devolvido sem executar';
/** Repetem até o prazo e não contam como `ERROR` (§3.4). */
const REPEATABLE = new Set(['55P03', '57014', '40P01']);
export const GRACEFUL_MAX_CONSECUTIVE_ERRORS = 3;

/** Prazo máximo: h_u + QT_HB/1000 + TTL + G + LT/1000 (em ms aqui), no relógio do worker (§3.4). */
export function gracefulDeadline(d: UnitDeps, hu: number): number {
  const p = d.params;
  return hu + p.heartbeatQueryTimeoutTotalMs + (p.leaseSeconds + p.recoveryGraceSeconds) * 1000 + p.lockTimeoutMs;
}

/**
 * Devolução antes do início por liberação graceful (SYSTEM_ARCHITECTURE §5 e §3.4; V368-02, V369-09, V3610-11,
 * V3611-04/05): quando o batimento inicial não é confirmado, a liberação graceful (com o filtro de token, que espera um
 * batimento pendente) é repetida, com pausas de 1 s, 2 s e depois LT, até uma resposta definitiva (1 linha: devolvido
 * antes do início; 0 linhas: o token já não é o do claim) ou até o prazo; no máximo 3 `ERROR` seguidos. Canal `graceful`.
 */
export async function runPrestartGraceful(d: UnitDeps, t: GracefulTarget, o: { executions?: number } = {}): Promise<GracefulResult> {
  const lim = unitLimits('prestart_return_graceful', d.params);
  const spec = { kind: 'prestart_return_graceful' as const, channel: lim.channel, timeouts: lim.timeouts, syncCommit: d.params.syncCommit, queryTimeoutMs: lim.queryTimeoutMs, acquireTimeoutMs: lim.acquireTimeoutMs };
  const deadline = gracefulDeadline(d, t.hu);
  const pauses = [1000, 2000];
  let errors = 0;
  for (let n = 1; ; n++) {
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    // o prazo vale antes de cada execução (inclusive depois da espera do canal e da releitura)
    if (n > 1 && d.clock.time.now() >= deadline) return { kind: 'stopped', reason: 'deadline', executions: n - 1 };
    const outcome = await d.envelope.run<{ status: 'queued' | 'dead'; prestart_returns: number }>({
      ...spec,
      body: async (tx) => {
        const sel = await rows<{ id: string }>(tx, REVOKE_SELECT_SQL, [t.jobId, t.token]);
        if (!sel[0]) throw new UnitRollback('not_ours');
        const ret = await rows<{ status: 'queued' | 'dead'; prestart_returns: number }>(tx, PRESTART_RETURN_SQL,
          [t.jobId, t.token, PRESTART_RETURN_LIMIT, GRACEFUL_CAUSE, BACKOFF_BASE_SECONDS]);
        if (!ret[0]) throw new UnitRollback('not_ours');
        if (ret[0].status === 'dead') await tx.query(PRESTART_EVIDENCE_SQL, [t.jobId, t.token]);
        return ret[0];
      },
    });
    const ex = execution(outcome);
    if (ex.kind === 'committed') {
      d.events('job.prestart_return', ex.value.status === 'dead' ? 'error' : 'warn', {
        job_id: t.jobId, job_type: t.jobType ?? null, prestart_returns: ex.value.prestart_returns, cause: GRACEFUL_CAUSE, via: 'prestart_return_graceful',
      });
      return { kind: 'returned', status: ex.value.status, prestartReturns: ex.value.prestart_returns, executions: n };
    }
    if (ex.kind === 'rolled_back') return { kind: 'not_ours', executions: n };
    if (ex.kind === 'error' && ex.sqlstate && !REPEATABLE.has(ex.sqlstate)) {
      errors++;
      if (errors >= GRACEFUL_MAX_CONSECUTIVE_ERRORS) return { kind: 'stopped', reason: 'errors', executions: n };
    } else {
      errors = 0;
    }
    if (ex.kind === 'unknown') {
      { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
      const re = execution(await d.envelope.run<{ status: string; lease_token: string | null } | null>({
        ...spec,
        body: async (tx) => (await rows<{ status: string; lease_token: string | null }>(tx, REREAD_SQL, [t.jobId]))[0] ?? null,
      }));
      if (re.kind !== 'committed') return { kind: 'stopped', reason: 'reread_failed', executions: n };
      if (!re.value || re.value.status !== 'running' || re.value.lease_token !== t.token) return { kind: 'stopped', reason: 'reread', executions: n };
    }
    // P3-3 (PR 3, G4): o limite de execuções (no encerramento, uma) tem motivo próprio; `deadline` é só o prazo
    if (o.executions !== undefined && n >= o.executions) return { kind: 'stopped', reason: 'executions', executions: n };
    const wait = pauses[n - 1] ?? d.params.lockTimeoutMs;
    if (d.clock.time.now() + wait >= deadline) return { kind: 'stopped', reason: 'deadline', executions: n };
    await pause(d.clock, wait);
  }
}

/**
 * Vaga única da tarefa de devolução graceful (§3.4; v3.6.13, V3612-09): no máximo uma por processo, sem segunda tarefa
 * concorrente ou em sequência; outro job que precise dela fica para a recuperação (`job.graceful_slot_busy`). O laço de
 * claims não a espera.
 */
export class GracefulSlot {
  private task: Promise<GracefulResult> | undefined;

  constructor(private readonly d: UnitDeps) {}

  get occupied(): boolean { return this.task !== undefined; }
  /** Tarefa em curso, se houver (o encerramento do PR 2c-2 a espera antes de fechar as conexões). */
  get inflight(): Promise<GracefulResult> | undefined { return this.task; }

  /** `executions`: limite de execuções (no encerramento, uma; SA §9, SIGTERM passo 1). */
  start(t: GracefulTarget, o: { executions?: number } = {}): Promise<GracefulResult> | 'busy' {
    if (this.task) {
      this.d.events('job.graceful_slot_busy', 'warn', { job_id: t.jobId });
      return 'busy';
    }
    const task = runPrestartGraceful(this.d, t, o).finally(() => { if (this.task === task) this.task = undefined; });
    this.task = task;
    return task;
  }
}
