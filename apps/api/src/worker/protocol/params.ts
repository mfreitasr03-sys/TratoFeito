/**
 * Parâmetros do protocolo S0.2 (PR 2b; decisão L10; ampliados no PR 2c-1).
 *
 * Os módulos recebem estes valores por injeção, num objeto congelado. A leitura das variáveis de ambiente e as regras
 * R-* (TP1–TP3) ficam fora do protocolo, em `src/shared/worker-params.ts` (PR 2c-1; antes `src/worker/params-env.ts`, movido no PR 6, D6-8). Os defaults são os da tabela de
 * parâmetros do DEPLOYMENT. Unidades: LT, ST, IT, HBL, HBQ e CC em milissegundos; HB, TTL, G e SF em segundos.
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
  readonly heartbeatLockTimeoutMs: number; // HBL
  readonly heartbeatQueryTimeoutMs: number; // HBQ
  readonly selfFenceSeconds: number; // SF
  /** CC (`client_connection_check_interval`); 0 = desligado (R-CC). Aplicado por `SET LOCAL` em toda unidade do PR 2. */
  readonly connectionCheckMs: number;
  readonly syncCommit: SyncCommitLevel; // <sc>, validado no boot (PR 2c)
}

export const DEFAULT_PROTOCOL_PARAMS: ProtocolParams = Object.freeze({
  lockTimeoutMs: 5000,
  statementTimeoutMs: 30000,
  idleInTxTimeoutMs: 30000,
  heartbeatSeconds: 30,
  leaseSeconds: 120,
  recoveryGraceSeconds: 30,
  heartbeatLockTimeoutMs: 2000,
  heartbeatQueryTimeoutMs: 10000,
  selfFenceSeconds: 100,
  connectionCheckMs: 5000,
  syncCommit: 'on',
});

/**
 * Constantes da recuperação (SYSTEM_ARCHITECTURE §3.4, tabela de timeouts; §5.2): não são parâmetros.
 * `query_timeout` da recuperação = 10 s + 2 s = 12 s (§3.4, "Limite por consulta").
 */
export const RECOVERY_LOCK_TIMEOUT_MS = 2000;
export const RECOVERY_STATEMENT_TIMEOUT_MS = 10000;
export const RECOVERY_IDLE_IN_TX_TIMEOUT_MS = 10000;
export const RECOVERY_QUERY_TIMEOUT_MS = RECOVERY_STATEMENT_TIMEOUT_MS + RECOVERY_LOCK_TIMEOUT_MS;

/** Limite de devoluções antes do início (constante, não parâmetro; SYSTEM_ARCHITECTURE §5). */
export const PRESTART_RETURN_LIMIT = 5;
/** Base do backoff em segundos (`$base = 30`, SYSTEM_ARCHITECTURE §5 e §5.2). */
export const BACKOFF_BASE_SECONDS = 30;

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
  /** QT_HB = HBQ + HBL, `query_timeout` de toda consulta de todo batimento (SYSTEM_ARCHITECTURE §3.4). */
  readonly heartbeatQueryTimeoutTotalMs: number;
}

export function deriveParams(p: ProtocolParams): DerivedParams {
  if (!SYNC_COMMIT_LEVELS.includes(p.syncCommit)) throw new Error(`synchronous_commit fora da lista fechada: ${String(p.syncCommit)}`);
  for (const k of ['lockTimeoutMs', 'statementTimeoutMs', 'idleInTxTimeoutMs', 'heartbeatSeconds', 'leaseSeconds', 'recoveryGraceSeconds',
    'heartbeatLockTimeoutMs', 'heartbeatQueryTimeoutMs', 'selfFenceSeconds'] as const) {
    if (!Number.isInteger(p[k]) || p[k] <= 0) throw new Error(`parâmetro do protocolo inválido: ${k}`);
  }
  if (!Number.isInteger(p.connectionCheckMs) || p.connectionCheckMs < 0) throw new Error('parâmetro do protocolo inválido: connectionCheckMs');
  const queryTimeoutMs = p.statementTimeoutMs + p.lockTimeoutMs;
  const acquireTimeoutMs = p.lockTimeoutMs;
  const containmentWaitMs = p.lockTimeoutMs;
  const containmentBoundMs = acquireTimeoutMs + 2 * containmentWaitMs + 2 * p.lockTimeoutMs;
  return Object.freeze({ ...p, queryTimeoutMs, acquireTimeoutMs, containmentWaitMs, containmentBoundMs,
    terminateAgeMs: queryTimeoutMs + containmentBoundMs,
    heartbeatQueryTimeoutTotalMs: p.heartbeatQueryTimeoutMs + p.heartbeatLockTimeoutMs });
}

/** Violação de configuração do protocolo: no boot, saída com código 1 (PR 2c liga o boot). */
export class ProtocolConfigViolation extends Error {
  constructor(readonly code: string, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = 'ProtocolConfigViolation';
  }
}
