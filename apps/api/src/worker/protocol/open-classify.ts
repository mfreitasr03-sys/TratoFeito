/**
 * Grupos da fase de abertura (SYSTEM_ARCHITECTURE §3.4, "Grupos da fase de abertura"). Funções puras.
 *
 * A classificação não lê a severidade. Um `ERROR` (uma `ErrorResponse` seguida de `ReadyForQuery`) vai ao grupo 1 ou 2
 * só se o SQLSTATE estiver na lista correspondente; fora delas, grupo 4. As listas de produção são vazias até a
 * homologação (constantes congeladas em `envelope.ts`).
 */
export type OpenGroup = 1 | 2 | 3 | 4;

export interface SqlStateLists {
  readonly group1: readonly string[];
  readonly group2: readonly string[];
}

/** Causas do grupo 3 (conexão ou protocolo) e do grupo 4 sem SQLSTATE. */
export type OpenCategory =
  | 'sqlstate' // ERROR com ReadyForQuery: o grupo vem do SQLSTATE
  | 'tx_status_not_idle'
  | 'query_timeout'
  | 'local_destroy'
  | 'connection_ended'
  | 'error_then_end'
  | 'error_without_rfq'
  | 'notice'
  | 'unexpected_results'
  | 'protocol_error'
  | 'rfq_listener_unavailable';

const GROUP3: ReadonlySet<OpenCategory> = new Set<OpenCategory>([
  'tx_status_not_idle', 'query_timeout', 'local_destroy', 'connection_ended', 'error_then_end', 'error_without_rfq',
  'notice', 'unexpected_results', 'protocol_error',
]);

export function groupOfSqlState(sqlstate: string | undefined, lists: SqlStateLists): OpenGroup {
  if (sqlstate && lists.group1.includes(sqlstate)) return 1;
  if (sqlstate && lists.group2.includes(sqlstate)) return 2;
  return 4;
}

export function classifyOpenFailure(category: OpenCategory, sqlstate: string | undefined, lists: SqlStateLists): OpenGroup {
  if (category === 'sqlstate') return groupOfSqlState(sqlstate, lists);
  if (GROUP3.has(category)) return 3;
  return 4; // rfq_listener_unavailable e qualquer desfecho que não se encaixe em 1 a 3
}

/** Motivo da pausa por grupo; os grupos 1 e 3 não pausam (a escalada do grupo 3 no claim é do PR 2c). */
export function pauseReasonOfGroup(g: OpenGroup): 'unit_open_permanent' | 'unit_open_unclassified' | null {
  if (g === 2) return 'unit_open_permanent';
  if (g === 4) return 'unit_open_unclassified';
  return null;
}

export function levelOfGroup(g: OpenGroup): 'warn' | 'error' {
  return g === 2 || g === 4 ? 'error' : 'warn';
}
