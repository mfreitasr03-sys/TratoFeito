/**
 * Classificação da resposta ao `COMMIT` (SYSTEM_ARCHITECTURE §3.4, itens (a), (a'), (b), (c), (d)). Função pura.
 * Só (a) confirma. Nenhum resultado desconhecido nem não confirmado autoriza o handler.
 */
export type CommitOutcome = 'confirmed' | 'not_confirmed' | 'unknown';

export interface CommitObservation {
  /** Tag de comando recebida (`result.command`), se a consulta resolveu. */
  readonly tag?: string;
  /** Quantidade de avisos (`'notice'`) recebidos entre o envio do `COMMIT` e a resposta. */
  readonly notices: number;
  /** Erro devolvido pelo servidor, se houve. */
  readonly error?: { readonly sqlstate?: string; readonly severity?: string };
  /** A sessão terminou (FATAL, 57P0x, `'end'`/`'error'`, destruição local). */
  readonly connectionLost: boolean;
  /** O `query_timeout` estourou. */
  readonly timedOut: boolean;
  /** Houve pedido de cancelamento antes da resposta. */
  readonly cancelRequested: boolean;
}

const SESSION_END_STATES = new Set(['57P01', '57P02', '57P03', '57P05']);

export function classifyCommit(o: CommitObservation): CommitOutcome {
  if (o.timedOut || o.connectionLost || o.cancelRequested) return 'unknown';
  // (b): qualquer aviso durante o COMMIT torna o resultado desconhecido, mesmo com erro ou tag (conservador).
  if (o.notices > 0) return 'unknown';
  if (o.error) {
    const fatal = o.error.severity === 'FATAL' || o.error.severity === 'PANIC'
      || (o.error.sqlstate !== undefined && (SESSION_END_STATES.has(o.error.sqlstate) || o.error.sqlstate.startsWith('08')));
    return fatal ? 'unknown' : 'not_confirmed';
  }
  if (o.tag === 'COMMIT') return 'confirmed';
  if (o.tag === 'ROLLBACK') return 'not_confirmed';
  return 'unknown';
}
