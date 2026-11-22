/**
 * Suporte de banco das suítes de componentes da S0.2 (PR 2a; TEST_STRATEGY R3 e TY3 (m19)(n)).
 *
 * - Conexão de fixture: credencial administrativa do banco de teste + `SET ROLE tf_test_admin`,
 *   `application_name = 'tf_test_fixture'`; fora do `db/pool.ts` e do pool do protocolo.
 * - Conexões das roles de teste com LOGIN (`tf_proto_hostile`, `tf_proto_diag`), sem `connectionString`.
 * - Marco e leitura do registro `test_write_audit`, ordenados por `seq` (bigserial), nunca por instante.
 *
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import pg from 'pg';
import { inject } from 'vitest';
import { ROLES } from './s02-provision.js';

export const FIXTURE_APP = 'tf_test_fixture';
export const MARKER_APP = 'tf_test_marker';

function baseUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL ausente na suíte de teste');
  const u = new URL(raw);
  if (!/test/.test(u.pathname)) throw new Error('a suíte S0.2 só roda em banco de teste');
  return u;
}

/** Conexão com a credencial administrativa do banco de teste (leitura do registro, marco, conferências). */
export async function adminClient(applicationName = 'tf_test_admin_check'): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: baseUrl().toString(), application_name: applicationName });
  await c.connect();
  return c;
}

/** Conexão de fixture: grava a preparação ANTES do estímulo e é fechada antes dele. */
export async function fixtureClient(): Promise<pg.Client> {
  const c = await adminClient(FIXTURE_APP);
  try {
    await c.query(`SET ROLE ${ROLES.admin}`);
    const r = (await c.query('SELECT session_user AS s, current_user AS u')).rows[0];
    if (r.u !== ROLES.admin) throw new Error(`fixture sem SET ROLE efetivo (current_user = ${r.u})`);
  } catch (e) {
    await c.end().catch(() => {});
    throw e;
  }
  return c;
}

/** Conexão de uma role de teste com LOGIN, montada sem `connectionString` (host, porta e banco da URL de teste). */
export function roleClientConfig(role: typeof ROLES.hostile | typeof ROLES.diag, applicationName: string): pg.ClientConfig {
  const u = baseUrl();
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')),
    user: role,
    password: inject('s02').loginPassword,
    application_name: applicationName,
  };
}

export async function roleClient(role: typeof ROLES.hostile | typeof ROLES.diag, applicationName: string): Promise<pg.Client> {
  const c = new pg.Client(roleClientConfig(role, applicationName));
  await c.connect();
  return c;
}

/** Grava o marco do registro pela credencial administrativa e devolve o `seq` dele. */
export async function writeMarker(admin: pg.Client): Promise<string> {
  const r = await admin.query(
    `INSERT INTO public.test_write_audit (application_name, table_name, operation) VALUES ($1, '-', 'MARK') RETURNING seq::text AS seq`,
    [MARKER_APP],
  );
  return r.rows[0].seq as string;
}

export interface AuditRow {
  seq: string; session_role: string; current_role_name: string; application_name: string | null;
  transaction_isolation: string | null; transaction_read_only: string | null; client_min_messages: string | null;
  idle_in_transaction_session_timeout: string | null; backend_pid: number; table_name: string; operation: string;
}

/** Linhas do registro com `seq` maior que o do marco, em ordem de `seq`. */
export async function auditAfter(admin: pg.Client, markerSeq: string): Promise<AuditRow[]> {
  const r = await admin.query(`SELECT seq::text AS seq, session_role, current_role_name, application_name, transaction_isolation,
      transaction_read_only, client_min_messages, idle_in_transaction_session_timeout, backend_pid, table_name, operation
    FROM public.test_write_audit WHERE seq > $1::bigint ORDER BY seq`, [markerSeq]);
  return r.rows as AuditRow[];
}

/** Regra do marco (R3): nenhuma linha depois do marco pode vir da fixture. Devolve as linhas que violam. */
export function fixtureLeaks(rows: AuditRow[]): AuditRow[] {
  return rows.filter((r) => r.current_role_name === ROLES.admin || r.application_name === FIXTURE_APP);
}
