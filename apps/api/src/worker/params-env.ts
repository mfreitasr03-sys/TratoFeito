import { DEFAULT_PROTOCOL_PARAMS, type ProtocolParams } from './protocol/params.js';

/**
 * Parâmetros do worker S0.2 pelo ambiente e regras do PR 2 (DEPLOYMENT, "Parâmetros"; TP1–TP3).
 *
 * Fora do protocolo (`src/worker/protocol` não lê ambiente; L10): este módulo lê as variáveis, aplica as regras
 * individuais e cruzadas **vigentes no PR 2** e devolve o conjunto exato de violações. Regras de PRs seguintes não
 * são lidas nem aplicadas aqui: R-MI, R-MJ, R-SG e R-HP (PR 3), R-BT, C2 e R-SLOW (PR 4/6). A matriz V1–V13 da
 * DEPLOYMENT, coluna "Esperado no PR 2", é o TP2. No boot (PR 2c-2), qualquer violação → saída com código 1 sem
 * reivindicar job (TP3). `<sc>` não vem do ambiente: é o `synchronous_commit` validado no servidor no boot (L15).
 */
export type Pr2Rule = 'R-TTL' | 'R-HB' | 'R-HBT' | 'R-SF' | 'R-G' | 'R-LT' | 'R-IT' | 'R-CC' | 'C1' | 'C3';

export const PR2_ENV = Object.freeze({
  leaseSeconds: 'JOB_LEASE_SECONDS',
  heartbeatSeconds: 'JOB_HEARTBEAT_SECONDS',
  heartbeatLockTimeoutMs: 'JOB_HEARTBEAT_LOCK_TIMEOUT_MS',
  heartbeatQueryTimeoutMs: 'JOB_HEARTBEAT_QUERY_TIMEOUT_MS',
  selfFenceSeconds: 'JOB_SELF_FENCE_SECONDS',
  recoveryGraceSeconds: 'JOB_RECOVERY_GRACE_SECONDS',
  lockTimeoutMs: 'WORKER_LOCK_TIMEOUT_MS',
  statementTimeoutMs: 'WORKER_STATEMENT_TIMEOUT_MS',
  idleInTxTimeoutMs: 'WORKER_IDLE_IN_TX_TIMEOUT_MS',
  connectionCheckMs: 'WORKER_CLIENT_CONNECTION_CHECK_MS',
} as const);

type NumericKey = keyof typeof PR2_ENV;

/** Regra individual de cada variável (a que recebe a violação quando o valor nem é inteiro). */
const OWN_RULE: Record<NumericKey, Pr2Rule> = {
  leaseSeconds: 'R-TTL', heartbeatSeconds: 'R-HB', heartbeatLockTimeoutMs: 'R-HBT', heartbeatQueryTimeoutMs: 'R-HBT',
  selfFenceSeconds: 'R-SF', recoveryGraceSeconds: 'R-G', lockTimeoutMs: 'R-LT', statementTimeoutMs: 'R-LT',
  idleInTxTimeoutMs: 'R-IT', connectionCheckMs: 'R-CC',
};

export interface Pr2Violation { readonly rule: Pr2Rule; readonly detail: string }

export type Pr2ParamsResult =
  | { readonly ok: true; readonly params: Omit<ProtocolParams, 'syncCommit'> }
  | { readonly ok: false; readonly violations: readonly Pr2Violation[] };

/** Lê as variáveis (ausente ou vazia = default) e devolve os parâmetros ou o conjunto de violações. */
export function readPr2Params(env: Readonly<Record<string, string | undefined>>): Pr2ParamsResult {
  const v: Pr2Violation[] = [];
  const val = {} as Record<NumericKey, number>;
  for (const k of Object.keys(PR2_ENV) as NumericKey[]) {
    const raw = env[PR2_ENV[k]];
    if (raw === undefined || raw.trim() === '') { val[k] = DEFAULT_PROTOCOL_PARAMS[k]; continue; }
    const n = Number(raw.trim());
    if (!/^-?\d+$/.test(raw.trim()) || !Number.isSafeInteger(n)) {
      v.push({ rule: OWN_RULE[k], detail: `${PR2_ENV[k]}=${JSON.stringify(raw)} não é inteiro` });
      val[k] = Number.NaN;
      continue;
    }
    val[k] = n;
  }
  if (v.length) return { ok: false, violations: v };
  return checkPr2Rules(val);
}

/** Aplica as regras do PR 2 a valores inteiros. Devolve todas as violações (o conjunto exato do TP2). */
export function checkPr2Rules(p: Record<NumericKey, number>): Pr2ParamsResult {
  const v: Pr2Violation[] = [];
  const { leaseSeconds: TTL, heartbeatSeconds: HB, heartbeatLockTimeoutMs: HBL, heartbeatQueryTimeoutMs: HBQ,
    selfFenceSeconds: SF, recoveryGraceSeconds: G, lockTimeoutMs: LT, statementTimeoutMs: ST, idleInTxTimeoutMs: IT, connectionCheckMs: CC } = p;
  if (!(TTL >= 30 && TTL <= 3600)) v.push({ rule: 'R-TTL', detail: `30 ≤ TTL ≤ 3600 (TTL=${TTL})` });
  if (!(HB >= 5 && HB <= TTL / 3)) v.push({ rule: 'R-HB', detail: `5 ≤ HB ≤ TTL/3 (HB=${HB}, TTL/3=${TTL / 3})` });
  if (!(HBL >= 100 && HBL < HBQ && HBQ < HB * 1000)) v.push({ rule: 'R-HBT', detail: `100 ≤ HBL < HBQ < HB×1000 (HBL=${HBL}, HBQ=${HBQ}, HB×1000=${HB * 1000})` });
  if (!(2 * HB + HBQ / 1000 <= SF && SF <= TTL - 10)) v.push({ rule: 'R-SF', detail: `2×HB + HBQ/1000 ≤ SF ≤ TTL − 10 (${2 * HB + HBQ / 1000} ≤ ${SF} ≤ ${TTL - 10})` });
  if (!(HB <= G && G <= TTL)) v.push({ rule: 'R-G', detail: `HB ≤ G ≤ TTL (HB=${HB}, G=${G}, TTL=${TTL})` });
  if (!(LT >= 100 && LT < ST)) v.push({ rule: 'R-LT', detail: `100 ≤ LT < ST (LT=${LT}, ST=${ST})` });
  if (!(IT >= 5000)) v.push({ rule: 'R-IT', detail: `IT ≥ 5000 (IT=${IT})` });
  if (!(CC === 0 || CC >= 1000)) v.push({ rule: 'R-CC', detail: `CC = 0 ou CC ≥ 1000 (CC=${CC})` });
  if (!(ST / 1000 + IT / 1000 < TTL + G)) v.push({ rule: 'C1', detail: `ST/1000 + IT/1000 < TTL + G (${ST / 1000 + IT / 1000} < ${TTL + G})` });
  if (!(SF + ST / 1000 <= TTL + G)) v.push({ rule: 'C3', detail: `SF + ST/1000 ≤ TTL + G (${SF + ST / 1000} ≤ ${TTL + G})` });
  if (v.length) return { ok: false, violations: v };
  return { ok: true, params: Object.freeze({ ...p }) };
}
