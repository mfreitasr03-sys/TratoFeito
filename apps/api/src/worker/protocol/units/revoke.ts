import { UnitRollback } from '../envelope.js';
import { BACKOFF_BASE_SECONDS } from '../params.js';
import type { UnitKind } from '../unit-kinds.js';
import { REREAD_SQL, REVOKE_COMPLETE_SQL, REVOKE_FAIL_SQL, REVOKE_GRACEFUL_SQL, REVOKE_SELECT_SQL } from './sql.js';
import { awaitChannelFree, execution, pause, rows, type UnitDeps } from './common.js';
import { unitLimits } from './timeouts.js';

export type RevokeKind = 'complete' | 'fail' | 'graceful';

export interface RevokeTarget {
  readonly jobId: string;
  readonly token: string;
  /** `last_error` da falha (só `fail`). */
  readonly error?: string;
}

export type RevokeResult =
  /** CAS com 1 linha e `COMMIT` confirmado. */
  | { readonly kind: 'revoked'; readonly executions: number }
  /** 0 linhas no `SELECT … FOR UPDATE` filtrado: posse perdida; `ROLLBACK`, `job.fenced`, nenhuma nova tentativa. */
  | { readonly kind: 'fenced'; readonly executions: number }
  /** Releitura NV9 depois de resultado desconhecido: o job já não é `running` com o token; para sem escrever. */
  | { readonly kind: 'stopped'; readonly executions: number }
  /** Releitura impossível: nenhuma escrita a mais (segue a §5.1). */
  | { readonly kind: 'reread_failed'; readonly executions: number }
  /** Orçamento de 3 execuções esgotado (`job.revoke_timeout`); o laço para o heartbeat (PR 2c-2). */
  | { readonly kind: 'gave_up'; readonly executions: number }
  /** Erro não contável. */
  | { readonly kind: 'failed'; readonly sqlstate?: string; readonly executions: number };

const COUNTABLE = new Set(['55P03', '57014']);
/** Pausas entre as execuções da revogação: 1 s e 2 s (§3.4). */
export const REVOKE_PAUSES_MS = Object.freeze([1000, 2000]);

const KIND: Record<RevokeKind, UnitKind> = { complete: 'revoke_complete', fail: 'revoke_fail', graceful: 'revoke_graceful' };

function updateFor(k: RevokeKind, t: RevokeTarget): [string, unknown[]] {
  if (k === 'complete') return [REVOKE_COMPLETE_SQL, [t.jobId, t.token]];
  if (k === 'fail') return [REVOKE_FAIL_SQL, [t.jobId, t.token, (t.error ?? 'erro').slice(0, 1000), BACKOFF_BASE_SECONDS]];
  return [REVOKE_GRACEFUL_SQL, [t.jobId, t.token]];
}

/**
 * Revogações (SYSTEM_ARCHITECTURE §5 e §5.1): conclusão, falha e liberação graceful depois do batimento inicial
 * confirmado. Transação própria; o `SELECT … FOR UPDATE` filtra pelo token **antes** de esperar o lock (zumbi: 0 linhas
 * sem esperar). Orçamento: 3 execuções (1 no SIGTERM), pausas de 1 s e 2 s; `55P03`, `57014` e resultado desconhecido
 * somam no mesmo contador; resultado desconhecido passa pela releitura NV9 sem lock, numa conexão nova (§3.4).
 */
export async function runRevoke(d: UnitDeps, k: RevokeKind, t: RevokeTarget, o: { executions?: number } = {}): Promise<RevokeResult> {
  const max = o.executions ?? 3;
  const kind = KIND[k];
  const lim = unitLimits(kind, d.params);
  const spec = { kind, channel: lim.channel, timeouts: lim.timeouts, syncCommit: d.params.syncCommit, queryTimeoutMs: lim.queryTimeoutMs, acquireTimeoutMs: lim.acquireTimeoutMs };
  for (let n = 1; n <= max; n++) {
    { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
    const outcome = await d.envelope.run<number>({
      ...spec,
      body: async (tx) => {
        const sel = await rows<{ id: string }>(tx, REVOKE_SELECT_SQL, [t.jobId, t.token]);
        if (!sel[0]) throw new UnitRollback('fenced');
        const [text, values] = updateFor(k, t);
        const r = await tx.query(text, values);
        // inalcançável com a linha travada pelo SELECT filtrado; por defesa, 0 linhas = posse perdida, sem COMMIT
        if ((r.rowCount ?? 0) !== 1) throw new UnitRollback('fenced');
        return 1;
      },
    });
    const ex = execution(outcome);
    if (ex.kind === 'committed') return { kind: 'revoked', executions: n };
    if (ex.kind === 'rolled_back') {
      d.events('job.fenced', 'warn', { job_id: t.jobId, revoke: k });
      return { kind: 'fenced', executions: n };
    }
    if (ex.kind === 'error' && ex.sqlstate && !COUNTABLE.has(ex.sqlstate)) return { kind: 'failed', sqlstate: ex.sqlstate, executions: n };
    if (ex.kind === 'unknown') {
      // NV9: relê sem lock, numa conexão nova (a mesma unidade, só leitura).
      { const w = awaitChannelFree(d, lim.channel); if (w) await w; }
      const re = execution(await d.envelope.run<{ status: string; lease_token: string | null } | null>({
        ...spec,
        body: async (tx) => (await rows<{ status: string; lease_token: string | null }>(tx, REREAD_SQL, [t.jobId]))[0] ?? null,
      }));
      if (re.kind !== 'committed') return { kind: 'reread_failed', executions: n };
      if (!re.value || re.value.status !== 'running' || re.value.lease_token !== t.token) return { kind: 'stopped', executions: n };
    }
    if (n < max) await pause(d.clock, REVOKE_PAUSES_MS[n - 1] ?? REVOKE_PAUSES_MS[REVOKE_PAUSES_MS.length - 1]);
  }
  d.events('job.revoke_timeout', 'error', { job_id: t.jobId, revoke: k, executions: max });
  return { kind: 'gave_up', executions: max };
}
