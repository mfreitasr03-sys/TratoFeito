import type { TimerHandle } from '../../../shared/clock.js';
import type { ChannelId } from '../channels.js';
import { UnitRollback } from '../envelope.js';
import { BACKOFF_BASE_SECONDS, PRESTART_RETURN_LIMIT } from '../params.js';
import { CLAIM_RELEASE_SELECT_SQL, PRESTART_EVIDENCE_SQL, PRESTART_RETURN_SQL } from './sql.js';
import { awaitChannelFree, execution, pause, rows, type UnitDeps } from './common.js';
import { unitLimits } from './timeouts.js';

/** Job cujo `COMMIT` do claim teve resultado desconhecido: o par `(id, token)` vem do `RETURNING` do claim. */
export interface ReleaseTarget {
  readonly jobId: string;
  readonly token: string;
  readonly jobType?: string;
}

export type ReleaseResult =
  /** O claim tinha confirmado: devolução antes do início (fila, ou `dead` no limite, com evidência). */
  | { readonly kind: 'returned'; readonly status: 'queued' | 'dead'; readonly prestartReturns: number; readonly executions: number }
  /** A linha não é do claim (o claim não confirmou, ou outro dono): `ROLLBACK` imediato, sem `UPDATE`. */
  | { readonly kind: 'not_ours'; readonly executions: number }
  /** Orçamento esgotado: nenhuma escrita a mais; o estado final é o da transação antiga (§3.4). */
  | { readonly kind: 'gave_up'; readonly executions: number }
  /** Erro não contável (SQLSTATE fora de `55P03`/`57014`): sem nova execução. */
  | { readonly kind: 'failed'; readonly sqlstate?: string; readonly executions: number };

/** Causa gravada em `prestart_error` pela liberação do claim. */
export const CLAIM_RELEASE_CAUSE = 'claim com resultado desconhecido; devolvido sem executar';

const COUNTABLE = new Set(['55P03', '57014']);
/** Pausas entre execuções da liberação imediata: 1 s e 2 s (§3.4). */
export const RELEASE_PAUSES_MS = Object.freeze([1000, 2000]);

export interface ReleaseOptions {
  /** 3 na liberação imediata; 1 no SIGTERM e na liberação adiada (§3.4). */
  readonly executions?: number;
  /** Canal: `job_unit` (imediata) ou `deferred_release` (adiada). */
  readonly channel?: ChannelId;
}

/**
 * Liberação do claim (SYSTEM_ARCHITECTURE §5 e §3.4): `SELECT … WHERE id FOR UPDATE` **só pelo id**, que espera (até LT)
 * a transação antiga do claim terminar; se o claim confirmou (`running` com o token), a devolução antes do início no
 * mesmo `UPDATE` da §5 e, no limite, a evidência na mesma transação; caso contrário, `ROLLBACK` imediato sem `UPDATE`.
 * Resultado desconhecido de uma execução → nova execução direta, **sem releitura sem lock** (V366-01).
 */
export async function runClaimRelease(d: UnitDeps, t: ReleaseTarget, o: ReleaseOptions = {}): Promise<ReleaseResult> {
  const max = o.executions ?? 3;
  const lim = unitLimits('claim_release', d.params, o.channel);
  for (let n = 1; n <= max; n++) {
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    const outcome = await d.envelope.run<{ status: 'queued' | 'dead'; prestart_returns: number } | null>({
      kind: 'claim_release',
      channel: lim.channel,
      timeouts: lim.timeouts,
      syncCommit: d.params.syncCommit,
      queryTimeoutMs: lim.queryTimeoutMs,
      acquireTimeoutMs: lim.acquireTimeoutMs,
      body: async (tx) => {
        const cur = await rows<{ status: string; lease_token: string | null }>(tx, CLAIM_RELEASE_SELECT_SQL, [t.jobId]);
        if (!cur[0] || cur[0].status !== 'running' || cur[0].lease_token !== t.token) throw new UnitRollback('not_ours');
        const ret = await rows<{ status: 'queued' | 'dead'; prestart_returns: number }>(tx, PRESTART_RETURN_SQL,
          [t.jobId, t.token, PRESTART_RETURN_LIMIT, CLAIM_RELEASE_CAUSE, BACKOFF_BASE_SECONDS]);
        if (!ret[0]) throw new UnitRollback('not_ours'); // inalcançável com a linha travada; conservador
        if (ret[0].status === 'dead') await tx.query(PRESTART_EVIDENCE_SQL, [t.jobId, t.token]);
        return ret[0];
      },
    });
    const ex = execution(outcome);
    if (ex.kind === 'committed' && ex.value) {
      d.events('job.prestart_return', ex.value.status === 'dead' ? 'error' : 'warn', {
        job_id: t.jobId, job_type: t.jobType ?? null, prestart_returns: ex.value.prestart_returns, cause: CLAIM_RELEASE_CAUSE, via: 'claim_release',
      });
      return { kind: 'returned', status: ex.value.status, prestartReturns: ex.value.prestart_returns, executions: n };
    }
    if (ex.kind === 'rolled_back') return { kind: 'not_ours', executions: n };
    if (ex.kind === 'error' && ex.sqlstate && !COUNTABLE.has(ex.sqlstate)) return { kind: 'failed', sqlstate: ex.sqlstate, executions: n };
    // 55P03, 57014, aquisição/abertura sem envio, ou resultado desconhecido: conta e, se houver orçamento, executa de novo.
    if (n < max) await pause(d.clock, RELEASE_PAUSES_MS[n - 1] ?? RELEASE_PAUSES_MS[RELEASE_PAUSES_MS.length - 1]);
  }
  d.events('job.claim_release_exhausted', 'warn', { job_id: t.jobId, executions: max });
  return { kind: 'gave_up', executions: max };
}

/**
 * Liberação adiada (SYSTEM_ARCHITECTURE §5; v3.6.14, V3613-05): atalho de latência, não garantia. Uma execução da
 * liberação do claim em t0 + IT/1000 + ST/1000 + LT/1000, só se esse instante for anterior a t0 + TTL. **Vaga única**
 * por processo: com a vaga ocupada, não se cria segunda pendente (nem concorrente nem em sequência); o job fica para a
 * devolução durável da recuperação (log `job.deferred_slot_busy`). Canal próprio (`deferred_release`).
 */
export class DeferredReleaseSlot {
  private pending: { target: ReleaseTarget; handle: TimerHandle; t0: number } | undefined;
  private running = false;

  constructor(private readonly d: UnitDeps, private readonly onResult?: (r: ReleaseResult) => void) {}

  get occupied(): boolean { return this.pending !== undefined || this.running; }

  /** Instante da execução adiada para um claim com fim do `UPDATE` em t0, ou `undefined` se não for antes de t0 + TTL. */
  dueAt(t0: number): number | undefined {
    const p = this.d.params;
    const due = t0 + p.idleInTxTimeoutMs + p.statementTimeoutMs + p.lockTimeoutMs;
    return due < t0 + p.leaseSeconds * 1000 ? due : undefined;
  }

  schedule(target: ReleaseTarget, t0: number): 'scheduled' | 'busy' | 'not_scheduled' {
    const due = this.dueAt(t0);
    if (due === undefined) return 'not_scheduled';
    // SA §5 (V369-09): com o instante já passado, a execução é imediata só se ainda for anterior a t0 + TTL.
    if (this.d.clock.time.now() >= this.leaseEnd(t0)) {
      this.d.events('job.deferred_release_skipped', 'warn', { job_id: target.jobId, reason: 'after_lease' });
      return 'not_scheduled';
    }
    if (this.occupied) {
      this.d.events('job.deferred_slot_busy', 'warn', { job_id: target.jobId });
      return 'busy';
    }
    const delay = Math.max(0, due - this.d.clock.time.now());
    const handle = this.d.clock.timers.setTimer(delay, () => {
      this.fire().catch((e: unknown) => {
        this.d.events('job.deferred_release_error', 'error', { job_id: target.jobId, error: (e as Error)?.name ?? 'erro' });
      });
    });
    this.pending = { target, handle, t0 };
    return 'scheduled';
  }

  private leaseEnd(t0: number): number { return t0 + this.d.params.leaseSeconds * 1000; }

  /** Executa agora a pendente, se houver (SIGTERM, passo 1; ligado no PR 2c-2/PR 3). */
  async runNow(): Promise<ReleaseResult | undefined> {
    if (!this.pending) return undefined;
    this.d.clock.timers.clearTimer(this.pending.handle);
    return this.fire();
  }

  cancel(): void {
    if (this.pending) this.d.clock.timers.clearTimer(this.pending.handle);
    this.pending = undefined;
  }

  private async fire(): Promise<ReleaseResult | undefined> {
    const p = this.pending;
    if (!p) return undefined;
    this.pending = undefined;
    if (this.d.clock.time.now() >= this.leaseEnd(p.t0)) {
      this.d.events('job.deferred_release_skipped', 'warn', { job_id: p.target.jobId, reason: 'after_lease' });
      return undefined;
    }
    this.running = true;
    try {
      const r = await runClaimRelease(this.d, p.target, { executions: 1, channel: 'deferred_release' });
      this.onResult?.(r);
      return r;
    } finally {
      this.running = false;
    }
  }
}
