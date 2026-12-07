import { DEFAULT_PROTOCOL_PARAMS, type ProtocolParams } from '../worker/protocol/params.js';

/**
 * Parâmetros do worker S0.2 pelo ambiente e regras do PR 2 (DEPLOYMENT, "Parâmetros"; TP1–TP3).
 *
 * Fora do protocolo (`src/worker/protocol` não lê ambiente; L10): este módulo lê as variáveis, aplica as regras
 * individuais e cruzadas e devolve o conjunto exato de violações. `readPr2Params`/`checkPr2Rules`: só as regras do
 * PR 2 (coluna "Esperado no PR 2" da matriz V1–V13, TP2). `readPr3Params`: as do PR 2 mais R-MI, R-MJ, R-SG e R-HP
 * (coluna "No PR 3", TP2-PR3). `readWorkerParams` (a que o boot usa): as do PR 3 mais R-BT e C2 (coluna "No PR 4+",
 * TP2-PR4) e, desde o PR 6, a R-SLOW (TP2-PR6). No boot, qualquer violação → saída com código 1 sem reivindicar
 * job (TP3).
 * `<sc>` não vem do ambiente: é o `synchronous_commit` validado no servidor no boot (L15).
 *
 * R-SLOW (PR 6): `JOB_SLOW_SECONDS` é lido e validado por `readWorkerParams` (JSON `{ "<tipo>": segundos }`,
 * sem default — ausente ou vazio = sem alertas; tipo desconhecido ou valor ≤ 0 é violação). O consumo é
 * a observabilidade do PR 6 (`/admin/jobs/health`, lista de jobs lentos); não há log por job no runtime.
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

// ------------------------------------------------------------------------------------------------ PR 3
export type Pr3Rule = Pr2Rule | 'R-MI' | 'R-MJ' | 'R-SG' | 'R-HP';
export interface Pr3Violation { readonly rule: Pr3Rule; readonly detail: string }

export const PR3_ENV = Object.freeze({
  maintenanceIntervalSeconds: 'JOB_MAINTENANCE_INTERVAL_SECONDS',
  maintenanceJitterSeconds: 'JOB_MAINTENANCE_JITTER_SECONDS',
  shutdownGraceSeconds: 'SHUTDOWN_GRACE_SECONDS',
  healthPort: 'WORKER_HEALTH_PORT',
} as const);

/** Parâmetros do processo do worker que entram no PR 3 (fora de `ProtocolParams`). */
export interface Pr3ProcessParams {
  /** MI (s): intervalo do laço de manutenção. */
  readonly maintenanceIntervalSeconds: number;
  /** MJ (s): jitter do laço de manutenção, sorteado em [−MJ, +MJ]. */
  readonly maintenanceJitterSeconds: number;
  /** SG (s): espera do handler no SIGTERM. */
  readonly shutdownGraceSeconds: number;
  /** Porta do health HTTP; `null` = desligado (padrão). */
  readonly healthPort: number | null;
}

export const DEFAULT_PR3_PROCESS_PARAMS: Pr3ProcessParams = Object.freeze({
  maintenanceIntervalSeconds: 30, maintenanceJitterSeconds: 5, shutdownGraceSeconds: 40, healthPort: null,
});

export type WorkerParamsResult =
  | { readonly ok: true; readonly params: Omit<ProtocolParams, 'syncCommit'>; readonly process: Pr3ProcessParams }
  | { readonly ok: false; readonly violations: readonly Pr3Violation[] };

const PR3_OWN_RULE = { maintenanceIntervalSeconds: 'R-MI', maintenanceJitterSeconds: 'R-MJ', shutdownGraceSeconds: 'R-SG', healthPort: 'R-HP' } as const;

/**
 * Regras vigentes no PR 3 (DEPLOYMENT, "Parâmetros"; TP1, TP2-PR3): todas as do PR 2 e, além delas, R-MI
 * (5 ≤ MI ≤ TTL/2), R-MJ (0 ≤ MJ ≤ MI/2), R-SG (SG ≥ ST/1000 + 5) e R-HP (vazio ou inteiro 1–65535). Devolve o
 * conjunto exato de violações; uma variável que nem é inteira viola só a regra dela, e as regras cruzadas que
 * dependem dela não são avaliadas (como no PR 2).
 */
export function readPr3Params(env: Readonly<Record<string, string | undefined>>): WorkerParamsResult {
  const v: Pr3Violation[] = [];
  const pr2 = readPr2Params(env);
  const p3 = { ...DEFAULT_PR3_PROCESS_PARAMS } as { -readonly [K in keyof Pr3ProcessParams]: Pr3ProcessParams[K] };
  const bad = new Set<keyof Pr3ProcessParams>();
  for (const k of Object.keys(PR3_ENV) as (keyof Pr3ProcessParams)[]) {
    const raw = env[PR3_ENV[k]];
    if (raw === undefined || raw.trim() === '') continue;
    const t = raw.trim();
    const n = Number(t);
    if (!/^-?\d+$/.test(t) || !Number.isSafeInteger(n)) {
      v.push({ rule: PR3_OWN_RULE[k], detail: `${PR3_ENV[k]}=${JSON.stringify(raw)} não é inteiro` });
      bad.add(k);
      continue;
    }
    (p3 as Record<string, number | null>)[k] = n;
  }
  // regras do PR 3 que dependem de TTL e ST: com valores do PR 2 inválidos, usa os lidos (ou o default) mesmo assim
  const base = pr2.ok ? pr2.params : null;
  const num = (k: keyof typeof PR2_ENV) => {
    const raw = env[PR2_ENV[k]];
    if (base) return base[k];
    if (raw === undefined || raw.trim() === '') return DEFAULT_PROTOCOL_PARAMS[k];
    return /^-?\d+$/.test(raw.trim()) ? Number(raw.trim()) : Number.NaN;
  };
  const TTL = num('leaseSeconds');
  const ST = num('statementTimeoutMs');
  const { maintenanceIntervalSeconds: MI, maintenanceJitterSeconds: MJ, shutdownGraceSeconds: SG, healthPort: HP } = p3;
  if (!bad.has('maintenanceIntervalSeconds') && !Number.isNaN(TTL) && !(MI >= 5 && MI <= TTL / 2)) {
    v.push({ rule: 'R-MI', detail: `5 ≤ MI ≤ TTL/2 (MI=${MI}, TTL/2=${TTL / 2})` });
  }
  if (!bad.has('maintenanceJitterSeconds') && !bad.has('maintenanceIntervalSeconds') && !(MJ >= 0 && MJ <= MI / 2)) {
    v.push({ rule: 'R-MJ', detail: `0 ≤ MJ ≤ MI/2 (MJ=${MJ}, MI/2=${MI / 2})` });
  }
  if (!bad.has('shutdownGraceSeconds') && !Number.isNaN(ST) && !(SG >= ST / 1000 + 5)) {
    v.push({ rule: 'R-SG', detail: `SG ≥ ST/1000 + 5 (SG=${SG}, ST/1000 + 5=${ST / 1000 + 5})` });
  }
  if (!bad.has('healthPort') && HP !== null && !(HP >= 1 && HP <= 65535)) {
    v.push({ rule: 'R-HP', detail: `WORKER_HEALTH_PORT vazio ou inteiro 1–65535 (${HP})` });
  }
  const all: Pr3Violation[] = [...(pr2.ok ? [] : pr2.violations), ...v];
  if (all.length || !pr2.ok) return { ok: false, violations: all };
  return { ok: true, params: pr2.params, process: Object.freeze({ ...p3 }) };
}

// ------------------------------------------------------------------------------------------------ PR 4
export type Pr4Rule = Pr3Rule | 'R-BT' | 'C2';
export interface Pr4Violation { readonly rule: Pr4Rule; readonly detail: string }

export const PR4_ENV = Object.freeze({ batchTxMaxSeconds: 'BATCH_TX_MAX_SECONDS' } as const);

/** Parâmetros do processo do worker até o PR 4: os do PR 3 e BT (fora de `ProtocolParams`). */
export interface WorkerProcessParams extends Pr3ProcessParams {
  /**
   * BT (s): prazo total de uma transação de dados (TX2, TX3), aplicado pelo worker antes de cada instrução
   * (SYSTEM_ARCHITECTURE §6.2; PostgreSQL 14–16 não tem `transaction_timeout`). Lido e validado desde o PR 4 (H1).
   */
  readonly batchTxMaxSeconds: number;
  /**
   * Limiares de job lento por tipo (s), da R-SLOW (PR 6; DEPLOYMENT, "Parâmetros"): `null` = sem alertas
   * (`JOB_SLOW_SECONDS` ausente ou vazio). Consumidos só pela observabilidade do PR 6.
   */
  readonly slowSeconds: Readonly<Record<string, number>> | null;
}

export const DEFAULT_WORKER_PROCESS_PARAMS: WorkerProcessParams = Object.freeze({ ...DEFAULT_PR3_PROCESS_PARAMS, batchTxMaxSeconds: 45, slowSeconds: null });

// ------------------------------------------------------------------------------------------------ PR 6
export type Pr6Rule = Pr4Rule | 'R-SLOW';
export interface Pr6Violation { readonly rule: Pr6Rule; readonly detail: string }

export const PR6_ENV = Object.freeze({ slowSeconds: 'JOB_SLOW_SECONDS' } as const);

/**
 * Tipos de job que o worker executa (espelha os `registerHandler` de `shared/job-handlers.ts`,
 * `modules/market-radar/jobs.ts` e `modules/credits/jobs.ts`): uma chave de `JOB_SLOW_SECONDS` fora
 * desta lista é tipo desconhecido e viola a R-SLOW (DEPLOYMENT, "Parâmetros").
 */
export const KNOWN_JOB_TYPES: readonly string[] = Object.freeze([
  'credits.monthly_grant', 'jobs.cleanup', 'market.aggregate', 'market.alerts',
  'market.freshness_snapshot', 'market.ingest', 'market.sync_schedules',
]);

export type WorkerParamsPr4Result =
  | { readonly ok: true; readonly params: Omit<ProtocolParams, 'syncCommit'>; readonly process: WorkerProcessParams }
  | { readonly ok: false; readonly violations: readonly Pr6Violation[] };

/**
 * Regras vigentes no PR 4 (DEPLOYMENT, "Parâmetros"; TP1, TP2-PR4): todas as do PR 3 e, além delas, R-BT (BT ≥ ST/1000)
 * e C2 (BT + ST/1000 < TTL + G). Devolve o conjunto exato de violações. Um BT que nem é inteiro viola só R-BT, e a C2 não é
 * avaliada; as regras de BT usam ST, TTL e G lidos (ou o default) mesmo quando outra regra do PR 2 falhou (como no PR 3).
 */
export function readWorkerParams(env: Readonly<Record<string, string | undefined>>): WorkerParamsPr4Result {
  const pr3 = readPr3Params(env);
  const v: Pr6Violation[] = [];
  let BT = DEFAULT_WORKER_PROCESS_PARAMS.batchTxMaxSeconds;
  let btBad = false;
  const raw = env[PR4_ENV.batchTxMaxSeconds];
  if (raw !== undefined && raw.trim() !== '') {
    const t = raw.trim();
    if (!/^-?\d+$/.test(t) || !Number.isSafeInteger(Number(t))) {
      v.push({ rule: 'R-BT', detail: `${PR4_ENV.batchTxMaxSeconds}=${JSON.stringify(raw)} não é inteiro` });
      btBad = true;
    } else BT = Number(t);
  }
  const num = (k: keyof typeof PR2_ENV) => {
    const r = env[PR2_ENV[k]];
    if (r === undefined || r.trim() === '') return DEFAULT_PROTOCOL_PARAMS[k];
    return /^-?\d+$/.test(r.trim()) ? Number(r.trim()) : Number.NaN;
  };
  const ST = num('statementTimeoutMs');
  const TTL = num('leaseSeconds');
  const G = num('recoveryGraceSeconds');
  if (!btBad && !Number.isNaN(ST) && !(BT >= ST / 1000)) v.push({ rule: 'R-BT', detail: `BT ≥ ST/1000 (BT=${BT}, ST/1000=${ST / 1000})` });
  if (!btBad && ![ST, TTL, G].some(Number.isNaN) && !(BT + ST / 1000 < TTL + G)) {
    v.push({ rule: 'C2', detail: `BT + ST/1000 < TTL + G (${BT + ST / 1000} < ${TTL + G})` });
  }
  // R-SLOW (PR 6): JSON `{ "<tipo>": segundos > 0 }`; ausente ou vazio = sem alertas; JSON inválido, não-objeto,
  // tipo desconhecido ou valor não-inteiro/≤ 0 viola só a R-SLOW (não afeta as demais regras).
  let slowSeconds: Readonly<Record<string, number>> | null = null;
  const rawSlow = env[PR6_ENV.slowSeconds];
  if (rawSlow !== undefined && rawSlow.trim() !== '') {
    let parsed: unknown = undefined;
    try { parsed = JSON.parse(rawSlow); } catch { /* abaixo */ }
    if (parsed === undefined) {
      v.push({ rule: 'R-SLOW', detail: `${PR6_ENV.slowSeconds}=${JSON.stringify(rawSlow)} não é JSON válido` });
    } else if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      v.push({ rule: 'R-SLOW', detail: `${PR6_ENV.slowSeconds} deve ser um objeto { "<tipo>": segundos }` });
    } else {
      const entries = Object.entries(parsed as Record<string, unknown>);
      const bad = entries.filter(([k, val]) =>
        !KNOWN_JOB_TYPES.includes(k) || typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0);
      if (bad.length) {
        v.push({ rule: 'R-SLOW', detail: `entradas inválidas em ${PR6_ENV.slowSeconds}: ${bad.map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(', ')} (tipo conhecido e inteiro > 0)` });
      } else {
        slowSeconds = Object.freeze(Object.fromEntries(entries) as Record<string, number>);
      }
    }
  }
  const all: Pr6Violation[] = [...(pr3.ok ? [] : pr3.violations), ...v];
  if (all.length || !pr3.ok) return { ok: false, violations: all };
  return { ok: true, params: pr3.params, process: Object.freeze({ ...pr3.process, batchTxMaxSeconds: BT, slowSeconds }) };
}
