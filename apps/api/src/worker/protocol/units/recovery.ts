import { BACKOFF_BASE_SECONDS, PRESTART_RETURN_LIMIT } from '../params.js';
import { RECOVERY_EVIDENCE_SQL, RECOVERY_RA_ONE_SQL, RECOVERY_RA_SQL, RECOVERY_RB_SQL } from './sql.js';
import { execution, rows, sqlstateOf, type UnitDeps } from './common.js';
import { unitLimits } from './timeouts.js';

interface RaRow {
  id: string; type: string; dedup_key: string | null; lease_token: string | null; claimed_at: Date | null;
  attempts: number; max_attempts: number; prestart_returns: number; prestart_error: string | null; last_error: string | null;
  ns: boolean; o14_suspect: boolean;
}
interface RbRow { id: string; status: 'queued' | 'dead'; prestart_returns: number }

/** Uma linha recuperada: o estado final do (R-b) e a classificação lida no (R-a), com a linha travada. */
export interface RecoveredRow {
  readonly id: string;
  readonly type: string;
  readonly status: 'queued' | 'dead';
  readonly prestartReturns: number;
  readonly ns: boolean;
  readonly o14Suspect: boolean;
}

export type RecoveryResult =
  | { readonly kind: 'done'; readonly recovered: readonly RecoveredRow[]; readonly evidence: number }
  /** Refeita linha a linha depois de falha da evidência no lote (§5.1, "Refazer por linha"). */
  | { readonly kind: 'redone'; readonly recovered: readonly RecoveredRow[]; readonly excluded: readonly string[] }
  /** Falha sistêmica da evidência: nada excluído, recuperação inteira suspensa com backoff. */
  | { readonly kind: 'systemic'; readonly sqlstate?: string }
  | { readonly kind: 'suspended'; readonly untilMs: number }
  /** Erro ou resultado desconhecido: as linhas são tentadas no ciclo seguinte. */
  | { readonly kind: 'error'; readonly cause: string; readonly sqlstate?: string };

/** Erro da inserção da evidência, propagado pelo corpo para o envoltório desfazer a transação inteira. */
class EvidenceInsertError extends Error {
  constructor(readonly cause: unknown, readonly ids: readonly string[]) {
    super('falha ao inserir a evidência de devolução antes do início');
    this.name = 'EvidenceInsertError';
  }
}

/** SQLSTATE de objeto ausente ou sem privilégio: falha sistêmica imediata (§5.1). */
export const SYSTEMIC_SQLSTATES: ReadonlySet<string> = new Set(['42P01', '42703', '42501']);
/**
 * Base do backoff do `$skip` e da suspensão: MI (30 s, default do DEPLOYMENT). MI é parâmetro do PR 3 (laço de
 * manutenção); no PR 2 a recuperação roda no laço do worker e usa o default como constante. Teto de 1 h (§5.1).
 */
export const SKIP_BACKOFF_BASE_MS = 30_000;
export const SKIP_BACKOFF_MAX_MS = 3_600_000;

/**
 * Memória do processo da recuperação (§5.1): o conjunto `$skip` (linhas excluídas por falha da evidência, cada uma com
 * o seu prazo e backoff MI, 2·MI, … até 1 h) e a suspensão por falha sistêmica. Vive só na memória do processo.
 */
export class RecoveryState {
  private readonly skip = new Map<string, { until: number; delay: number }>();
  private suspendedUntil = 0;
  private suspendDelay = 0;

  activeSkip(now: number): string[] { return [...this.skip.entries()].filter(([, v]) => v.until > now).map(([k]) => k); }
  isSuspended(now: number): boolean { return now < this.suspendedUntil; }
  get suspendedUntilMs(): number { return this.suspendedUntil; }
  skipped(id: string): { until: number; delay: number } | undefined { return this.skip.get(id); }

  exclude(id: string, now: number): void {
    const prev = this.skip.get(id);
    const delay = prev ? Math.min(prev.delay * 2, SKIP_BACKOFF_MAX_MS) : SKIP_BACKOFF_BASE_MS;
    this.skip.set(id, { until: now + delay, delay });
  }

  suspend(now: number): void {
    this.suspendDelay = this.suspendDelay ? Math.min(this.suspendDelay * 2, SKIP_BACKOFF_MAX_MS) : SKIP_BACKOFF_BASE_MS;
    this.suspendedUntil = now + this.suspendDelay;
  }

  clearSuspension(): void { this.suspendDelay = 0; this.suspendedUntil = 0; }
}

function evidenceFor(ra: RaRow[], rb: RbRow[]): { ids: string[]; reasons: string[]; tokens: string[] } {
  const byId = new Map(ra.map((r) => [r.id, r]));
  const out = { ids: [] as string[], reasons: [] as string[], tokens: [] as string[] };
  for (const b of rb) {
    const a = byId.get(b.id);
    if (!a || !a.lease_token) continue; // linha legada sem token: nenhuma evidência (a tabela exige claim_token)
    if (a.ns && b.status === 'dead') { out.ids.push(b.id); out.reasons.push('prestart_limit'); out.tokens.push(a.lease_token); }
    if (a.o14_suspect) { out.ids.push(b.id); out.reasons.push('o14_suspect'); out.tokens.push(a.lease_token); }
  }
  return out;
}

function recovered(ra: RaRow[], rb: RbRow[]): RecoveredRow[] {
  const byId = new Map(ra.map((r) => [r.id, r]));
  return rb.map((b) => {
    const a = byId.get(b.id)!;
    return { id: b.id, type: a.type, status: b.status, prestartReturns: b.prestart_returns, ns: a.ns, o14Suspect: a.o14_suspect };
  });
}

/**
 * Recuperação (SYSTEM_ARCHITECTURE §5.2): transação própria, duas instruções e a evidência na mesma transação.
 * (R-a) nunca espera (`SKIP LOCKED`); (R-b) reconfirma o vencimento com `clock_timestamp()` posterior ao lock e aplica:
 * NS (execução não iniciada) → devolução antes do início, sem consumir tentativa; demais → `attempts` preservado,
 * backoff ou `dead`. Desde o PR 3 roda no laço de manutenção (canal `maintenance`), com o portão aberto (decidido pelo
 * laço).
 */
export async function runRecovery(d: UnitDeps, state: RecoveryState): Promise<RecoveryResult> {
  const now = d.clock.time.now();
  if (state.isSuspended(now)) return { kind: 'suspended', untilMs: state.suspendedUntilMs };
  const out = await batch(d, state.activeSkip(now), undefined);
  if (out.kind === 'ok') {
    state.clearSuspension();
    logReturns(d, out.rows);
    return { kind: 'done', recovered: out.rows, evidence: out.evidence };
  }
  if (out.kind === 'evidence_failed') return redo(d, state, out.ids);
  return { kind: 'error', cause: out.cause, sqlstate: out.sqlstate };
}

type BatchOut =
  | { kind: 'ok'; rows: RecoveredRow[]; evidence: number }
  | { kind: 'evidence_failed'; ids: readonly string[]; sqlstate?: string }
  | { kind: 'error'; cause: string; sqlstate?: string };

async function batch(d: UnitDeps, skip: string[], oneId: string | undefined): Promise<BatchOut> {
  const lim = unitLimits('recovery', d.params);
  const g = d.params.recoveryGraceSeconds;
  const outcome = await d.envelope.run<{ ra: RaRow[]; rb: RbRow[]; evidence: number }>({
    kind: 'recovery',
    channel: lim.channel,
    timeouts: lim.timeouts,
    syncCommit: d.params.syncCommit,
    queryTimeoutMs: lim.queryTimeoutMs,
    acquireTimeoutMs: lim.acquireTimeoutMs,
    body: async (tx) => {
      const ra = oneId === undefined
        ? await rows<RaRow & Record<string, unknown>>(tx, RECOVERY_RA_SQL, [g, skip])
        : await rows<RaRow & Record<string, unknown>>(tx, RECOVERY_RA_ONE_SQL, [g, skip, oneId]);
      if (!ra.length) return { ra, rb: [], evidence: 0 };
      const rb = await rows<RbRow & Record<string, unknown>>(tx, RECOVERY_RB_SQL, [ra.map((r) => r.id), g, PRESTART_RETURN_LIMIT, BACKOFF_BASE_SECONDS]);
      const ev = evidenceFor(ra, rb);
      if (ev.ids.length) {
        try {
          await tx.query(RECOVERY_EVIDENCE_SQL, [ev.ids, ev.reasons, ev.tokens]);
        } catch (e) {
          throw new EvidenceInsertError(e, ra.map((r) => r.id));
        }
      }
      return { ra, rb, evidence: ev.ids.length };
    },
  });
  if (outcome.status === 'committed') return { kind: 'ok', rows: recovered(outcome.value.ra, outcome.value.rb), evidence: outcome.value.evidence };
  if (outcome.status === 'body_failed' && !outcome.unknown && outcome.error instanceof EvidenceInsertError) {
    return { kind: 'evidence_failed', ids: outcome.error.ids, sqlstate: sqlstateOf(outcome.error.cause) };
  }
  const ex = execution(outcome);
  return { kind: 'error', cause: ex.kind === 'error' || ex.kind === 'unknown' ? ex.cause : ex.kind, sqlstate: ex.kind === 'error' ? ex.sqlstate : undefined };
}

/** Refaz o ciclo uma linha por transação, com exclusão por linha ou suspensão sistêmica (§5.1). */
async function redo(d: UnitDeps, state: RecoveryState, ids: readonly string[]): Promise<RecoveryResult> {
  const done: RecoveredRow[] = [];
  const pending: { id: string; sqlstate?: string }[] = []; // falhas das 3 primeiras linhas, decididas depois
  const excluded: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const out = await batch(d, state.activeSkip(d.clock.time.now()), ids[i]);
    if (out.kind === 'ok') { done.push(...out.rows); logReturns(d, out.rows); continue; }
    if (out.kind === 'error') continue; // a linha é tentada no ciclo seguinte
    if (out.sqlstate && SYSTEMIC_SQLSTATES.has(out.sqlstate)) return systemic(d, state, out.sqlstate);
    if (i < 3) {
      pending.push({ id: ids[i], sqlstate: out.sqlstate });
      if (pending.length === 3 && pending.every((p) => p.sqlstate === pending[0].sqlstate)) return systemic(d, state, pending[0].sqlstate);
      continue;
    }
    excludeRow(d, state, ids[i], out.sqlstate, excluded);
  }
  for (const p of pending) excludeRow(d, state, p.id, p.sqlstate, excluded);
  return { kind: 'redone', recovered: done, excluded };
}

function excludeRow(d: UnitDeps, state: RecoveryState, id: string, sqlstate: string | undefined, excluded: string[]): void {
  state.exclude(id, d.clock.time.now());
  excluded.push(id);
  d.events('job.evidence_insert_failed', 'error', { job_id: id, sqlstate: sqlstate ?? null });
}

function systemic(d: UnitDeps, state: RecoveryState, sqlstate: string | undefined): RecoveryResult {
  state.suspend(d.clock.time.now());
  d.events('job.evidence_insert_systemic', 'error', { sqlstate: sqlstate ?? null, suspended_until: state.suspendedUntilMs });
  return { kind: 'systemic', sqlstate };
}

function logReturns(d: UnitDeps, rs: readonly RecoveredRow[]): void {
  for (const r of rs) {
    if (!r.ns) continue;
    d.events('job.prestart_return', r.status === 'dead' ? 'error' : 'warn', {
      job_id: r.id, job_type: r.type, prestart_returns: r.prestartReturns, cause: 'claim sem início confirmado (lease vencido)', via: 'recovery',
    });
  }
}
