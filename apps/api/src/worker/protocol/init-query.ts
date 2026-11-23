import type pg from 'pg';
import type { TimeSource } from '../../shared/clock.js';
import type { ProtocolEvents } from './events.js';
import { RateLimiter } from './rate-limit.js';

/**
 * Consulta de inicialização e identidade da sessão (SYSTEM_ARCHITECTURE §3.4, "Identidade da sessão").
 * Roda logo depois de conectar, antes de qualquer unidade, com `query_timeout` LT (no pool, pelo `onConnect`).
 * `cmm` (`client_min_messages`) é só diagnóstico (§3.4, "Fase de abertura").
 */
export const INIT_QUERY_SQL = "SELECT pg_backend_pid() AS pid, to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS bs, "
  + "current_setting('application_name') AS app, current_setting('track_activities') AS ta, "
  + "current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro, "
  + "(SELECT setting::bigint FROM pg_settings WHERE name = 'idle_session_timeout') AS ist, "
  + "(SELECT unit FROM pg_settings WHERE name = 'idle_session_timeout') AS ist_unit, "
  + "pg_is_in_recovery() AS rec, session_user AS su, current_user AS cu, current_setting('client_min_messages') AS cmm "
  + 'FROM pg_stat_activity WHERE pid = pg_backend_pid()';

/** Formato fixo do `bs` gerado pelo servidor (UTC, seis casas, sufixo `+00`). */
export const BS_FORMAT = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}\+00$/;
/** Mínimo de `idle_session_timeout` quando ligado: o dobro de P_sw (35 s). */
export const MIN_IDLE_SESSION_TIMEOUT_MS = 70_000;

export interface SessionIdentity {
  readonly processID: number;
  readonly secretKey: number;
  readonly pid: number;
  readonly bs: string;
  readonly appName: string;
}

/** `unverified`: a conexão chegou à unidade sem a consulta de inicialização ter confirmado a identidade (PR2B2-02). */
export type IdentityCondition = 'i_pid' | 'ii_rows' | 'iii_app' | 'iv_track_activities' | 'v_recovery' | 'vi_role_or_idle_session' | 'unreadable' | 'unverified';

export class IdentityMismatch extends Error {
  constructor(readonly condition: IdentityCondition, message: string) {
    super(message);
    this.name = 'IdentityMismatch';
  }
}

export interface InitRow {
  pid: number; bs: string; app: string; ta: string; iso: string; ro: string; ist: string | number | null;
  ist_unit: string | null; rec: boolean; su: string; cu: string; cmm: string;
}

/** Diagnóstico `worker.tx_default_unexpected`, no máximo um por minuto por processo. */
export class InitDiagnostics {
  private readonly limiter: RateLimiter;
  constructor(time: TimeSource, private readonly events: ProtocolEvents) { this.limiter = new RateLimiter(time); }
  report(row: InitRow): void {
    const isoOff = row.iso !== 'read committed';
    const roOn = row.ro === 'on' && row.rec === false;
    const cmmSuppresses = row.cmm === 'error';
    if (!isoOff && !roOn && !cmmSuppresses) return;
    const r = this.limiter.hit('tx_default_unexpected');
    if (!r.emit) return;
    this.events('worker.tx_default_unexpected', 'warn', {
      transaction_isolation: row.iso, transaction_read_only: row.ro, client_min_messages: row.cmm, suppressed: r.suppressed,
    });
  }
}

/** Confere as condições (i) a (vi). Lança `IdentityMismatch` com a condição violada. Função pura sobre as linhas. */
export function checkIdentity(rows: InitRow[], processID: number | undefined, expectedApp: string): InitRow {
  if (rows.length !== 1) throw new IdentityMismatch('ii_rows', `consulta de inicialização devolveu ${rows.length} linhas`);
  const r = rows[0];
  if (typeof r.iso !== 'string' || typeof r.ro !== 'string' || typeof r.rec !== 'boolean') throw new IdentityMismatch('unreadable', 'iso, ro ou rec ilegível');
  if (typeof processID !== 'number' || r.pid !== processID) throw new IdentityMismatch('i_pid', 'pid diferente do BackendKeyData');
  if (r.app !== expectedApp) throw new IdentityMismatch('iii_app', 'application_name diferente do esperado');
  if (r.ta !== 'on') throw new IdentityMismatch('iv_track_activities', 'track_activities desligado');
  if (r.rec !== false) throw new IdentityMismatch('v_recovery', 'servidor em recuperação');
  const ist = r.ist === null ? NaN : Number(r.ist);
  if (r.cu !== r.su || r.ist_unit !== 'ms' || !Number.isFinite(ist) || !(ist === 0 || ist >= MIN_IDLE_SESSION_TIMEOUT_MS)) {
    throw new IdentityMismatch('vi_role_or_idle_session', 'current_user diferente de session_user ou idle_session_timeout inválido');
  }
  if (typeof r.bs !== 'string' || !BS_FORMAT.test(r.bs)) throw new IdentityMismatch('unreadable', 'backend_start fora do formato fixo');
  return r;
}

const identities = new WeakMap<object, SessionIdentity>();

export function identityOf(client: pg.ClientBase): SessionIdentity | undefined {
  return identities.get(client);
}

interface KeyedClient { processID?: number; secretKey?: number }

/** Executa a consulta de inicialização com `query_timeout` e guarda a identidade. Emite `worker.identity_mismatch`. */
export async function runInitQuery(client: pg.ClientBase, expectedApp: string, timeoutMs: number, diag: InitDiagnostics, events: ProtocolEvents): Promise<SessionIdentity> {
  const keyed = client as unknown as KeyedClient;
  try {
    const res = await client.query({ text: INIT_QUERY_SQL, query_timeout: timeoutMs } as pg.QueryConfig);
    const row = checkIdentity(res.rows as InitRow[], keyed.processID, expectedApp);
    diag.report(row);
    const id: SessionIdentity = Object.freeze({ processID: keyed.processID!, secretKey: keyed.secretKey!, pid: row.pid, bs: row.bs, appName: expectedApp });
    identities.set(client, id);
    return id;
  } catch (e) {
    if (e instanceof IdentityMismatch) events('worker.identity_mismatch', 'error', { condition: e.condition });
    throw e;
  }
}
