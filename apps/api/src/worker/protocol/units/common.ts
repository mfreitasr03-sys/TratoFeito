import type { Clock, TimerHandle } from '../../../shared/clock.js';
import type { ChannelId, OrphanRegistry } from '../channels.js';
import type { UnitEnvelope, UnitOutcome, UnitTx } from '../envelope.js';
import type { ProtocolEvents } from '../events.js';
import type { DerivedParams } from '../params.js';

/** Dependências comuns das unidades de posse (injetadas; nada lê ambiente nem importa `db/pool.ts`). */
export interface UnitDeps {
  readonly envelope: UnitEnvelope;
  readonly params: DerivedParams;
  readonly events: ProtocolEvents;
  readonly clock: Clock;
  /** Conjunto de órfãos do processo (o mesmo do envoltório): as unidades com orçamento esperam o canal ficar livre. */
  readonly orphans?: OrphanRegistry;
}

/**
 * Regra do canal × unidades com orçamento (PR 2c-1; registrado no CHANGELOG): um canal com órfão não confirmado não envia
 * outro `COMMIT` até a contenção confirmar (§3.4). A liberação do claim, a devolução graceful, as revogações e a
 * releitura NV9 rodam no canal em que o `COMMIT` anterior pode ter ficado em contenção; antes de cada execução, esperam a
 * confirmação por até B_c (o limite da contenção, hipótese da §3.4). Esgotado o prazo, a execução segue e o envoltório
 * a recusa (`channel_blocked`, resultado desconhecido, contado no orçamento). Nenhuma escrita a mais: só ordena.
 * Devolve `undefined` com o canal livre (o chamador só aguarda quando há o que esperar).
 */
export function awaitChannelFree(d: UnitDeps, channel: ChannelId): Promise<void> | undefined {
  const orphans = d.orphans;
  // canal livre: nada a esperar, e nenhuma volta de microtarefa (a reserva do canal pelo envoltório segue síncrona)
  if (!orphans || !orphans.blocked(channel)) return undefined;
  return new Promise((resolve) => {
    let done = false;
    let off: (() => void) | undefined;
    let handle: TimerHandle | undefined;
    const finish = () => { if (done) return; done = true; off?.(); if (handle) d.clock.timers.clearTimer(handle); resolve(); };
    off = orphans.onChange(() => { if (!orphans.blocked(channel)) finish(); });
    handle = d.clock.timers.setTimer(d.params.containmentBoundMs, finish);
  });
}

/** Pausa pelo agendador injetado (o `ManualClock` dos testes só a dispara quando o teste manda). */
export function pause(clock: Clock, ms: number): Promise<void> {
  return new Promise((resolve) => { clock.timers.setTimer(ms, resolve); });
}

/** SQLSTATE de um erro do servidor, se houver. */
export function sqlstateOf(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length === 5 ? code : undefined;
}

/**
 * Desfecho de uma execução, na linguagem dos orçamentos da §3.4:
 * - `committed`: o `COMMIT` confirmou (classificação (a));
 * - `rolled_back`: o corpo pediu `ROLLBACK` (resultado conhecido, nada escrito);
 * - `error`: erro conhecido (`ROLLBACK` feito ou nenhum `BEGIN` enviado), com o SQLSTATE quando houver;
 * - `unknown`: resultado desconhecido (QT, perda de conexão, aviso no `COMMIT`, canal bloqueado).
 */
export type Execution<T> =
  | { readonly kind: 'committed'; readonly value: T }
  | { readonly kind: 'rolled_back'; readonly reason: unknown }
  | { readonly kind: 'error'; readonly sqlstate?: string; readonly cause: string }
  | { readonly kind: 'unknown'; readonly cause: string; readonly value?: T };

export function execution<T>(o: UnitOutcome<T>): Execution<T> {
  switch (o.status) {
    case 'committed': return { kind: 'committed', value: o.value };
    case 'rolled_back': return { kind: 'rolled_back', reason: o.reason };
    case 'commit_not_confirmed': return { kind: 'error', sqlstate: o.sqlstate, cause: 'commit_not_confirmed' };
    case 'commit_unknown': return { kind: 'unknown', cause: 'commit_unknown', value: o.value };
    case 'body_failed': return o.unknown ? { kind: 'unknown', cause: 'body_unknown' } : { kind: 'error', sqlstate: sqlstateOf(o.error), cause: 'body_error' };
    // "A da aquisição estourada" (§3.4): nada foi enviado; o resultado é conhecido.
    case 'acquire_failed': return { kind: 'error', cause: `acquire_${o.reason}` };
    // Falha na abertura: nenhum corpo foi enviado e a conexão foi destruída; o resultado é conhecido. Nos grupos 1 a 4
    // "o canal segue o orçamento e o ritmo dele" (§3.4): conta uma execução, sem SQLSTATE (não é erro do corpo, e não
    // encerra o orçamento nem conta como `ERROR` da devolução graceful; achado P2-1 da auditoria do PR 2c-1).
    case 'open_failed': return { kind: 'error', cause: `open_group_${o.group}` };
    // "A unidade do job bloqueada falha como resultado desconhecido" (§3.4, regra do canal).
    case 'channel_blocked': return { kind: 'unknown', cause: 'channel_blocked' };
  }
}

/** Executa uma consulta do corpo e devolve as linhas. */
export async function rows<R extends Record<string, unknown>>(tx: UnitTx, text: string, values: unknown[]): Promise<R[]> {
  return (await tx.query<R>(text, values)).rows;
}
