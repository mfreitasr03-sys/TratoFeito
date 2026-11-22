/**
 * Parâmetros do protocolo S0.2 (PR 2b; decisão L10).
 *
 * No PR 2b os módulos recebem estes valores por injeção, num objeto congelado. Não há leitura de variáveis de
 * ambiente nem validação das regras R-* (TP1–TP3, PR 2c). Os defaults são os da tabela de parâmetros do DEPLOYMENT.
 * Unidades: LT, ST e IT em milissegundos; HB, TTL e G em segundos, como na tabela.
 */
export type SyncCommitLevel = 'on' | 'remote_apply';

/** Lista fechada dos valores de `synchronous_commit` aceitos (SYSTEM_ARCHITECTURE §3.4, "`synchronous_commit` fixado por `SET LOCAL`"). */
export const SYNC_COMMIT_LEVELS: readonly SyncCommitLevel[] = Object.freeze(['on', 'remote_apply'] as const);

export interface ProtocolParams {
  readonly lockTimeoutMs: number; // LT
  readonly statementTimeoutMs: number; // ST
  readonly idleInTxTimeoutMs: number; // IT
  readonly heartbeatSeconds: number; // HB
  readonly leaseSeconds: number; // TTL
  readonly recoveryGraceSeconds: number; // G
  readonly syncCommit: SyncCommitLevel; // <sc>, validado no boot (PR 2c)
}

export const DEFAULT_PROTOCOL_PARAMS: ProtocolParams = Object.freeze({
  lockTimeoutMs: 5000,
  statementTimeoutMs: 30000,
  idleInTxTimeoutMs: 30000,
  heartbeatSeconds: 30,
  leaseSeconds: 120,
  recoveryGraceSeconds: 30,
  syncCommit: 'on',
});

/** Período da varredura, constante (não é parâmetro): P_sw = 35 s. */
export const SWEEP_PERIOD_MS = 35_000;

/** Valores derivados (SYSTEM_ARCHITECTURE §3.4, "Limites finitos no cliente" e "Limites"). */
export interface DerivedParams extends ProtocolParams {
  /** QT = ST + LT, `query_timeout` de cada consulta das unidades com QT. */
  readonly queryTimeoutMs: number;
  /** CA = LT, prazo de aquisição e de criação de conexão. */
  readonly acquireTimeoutMs: number;
  /** W = LT, espera da contenção. */
  readonly containmentWaitMs: number;
  /** B_c = CA + 2·W + 2·LT. */
  readonly containmentBoundMs: number;
  /** A_t = QT/1000 + B_c (em milissegundos aqui). */
  readonly terminateAgeMs: number;
}

export function deriveParams(p: ProtocolParams): DerivedParams {
  if (!SYNC_COMMIT_LEVELS.includes(p.syncCommit)) throw new Error(`synchronous_commit fora da lista fechada: ${String(p.syncCommit)}`);
  for (const k of ['lockTimeoutMs', 'statementTimeoutMs', 'idleInTxTimeoutMs', 'heartbeatSeconds', 'leaseSeconds', 'recoveryGraceSeconds'] as const) {
    if (!Number.isInteger(p[k]) || p[k] <= 0) throw new Error(`parâmetro do protocolo inválido: ${k}`);
  }
  const queryTimeoutMs = p.statementTimeoutMs + p.lockTimeoutMs;
  const acquireTimeoutMs = p.lockTimeoutMs;
  const containmentWaitMs = p.lockTimeoutMs;
  const containmentBoundMs = acquireTimeoutMs + 2 * containmentWaitMs + 2 * p.lockTimeoutMs;
  return Object.freeze({ ...p, queryTimeoutMs, acquireTimeoutMs, containmentWaitMs, containmentBoundMs,
    terminateAgeMs: queryTimeoutMs + containmentBoundMs });
}

/** Violação de configuração do protocolo: no boot, saída com código 1 (PR 2c liga o boot). */
export class ProtocolConfigViolation extends Error {
  constructor(readonly code: string, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = 'ProtocolConfigViolation';
  }
}
