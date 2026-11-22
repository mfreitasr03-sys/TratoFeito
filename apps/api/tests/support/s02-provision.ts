/**
 * Provisionamento de teste da S0.2 (PR 2a; TEST_STRATEGY R3 e TY3 (m19)(n); V3622-01 e V3622-02).
 *
 * Roda no `global-setup`, DEPOIS do `DROP SCHEMA public CASCADE`, do `CREATE SCHEMA public` e do `migrate()`,
 * a cada execução da suíte. Só toca nas três roles abaixo e em objetos do schema `public` do banco de teste.
 *
 * - `tf_test_admin`: NOLOGIN; usada pela conexão de fixture com `SET ROLE` (credencial administrativa já existente).
 * - `tf_proto_hostile`: LOGIN; padrões hostis por role e banco (`read_only = on`, `serializable`). O pool do protocolo
 *   exige `current_user = session_user` (SYSTEM_ARCHITECTURE §3.4, condição (vi)), e `ALTER ROLE … IN DATABASE SET`
 *   só vale no login; por isso a role precisa de LOGIN real, e não de `SET ROLE`.
 * - `tf_proto_diag`: LOGIN; sem NENHUMA configuração de role ou de banco (o (m19)(n) aplica e reverte a sua).
 *
 * A senha das roles com LOGIN é aleatória, gerada a cada execução e entregue aos testes por `provide`/`inject`;
 * não fica no repositório nem na CI. Nenhuma das roles tem atributo privilegiado; se já existir uma role com
 * esse nome e algum atributo privilegiado, o provisionamento falha em vez de reutilizá-la.
 */
import crypto from 'node:crypto';
import type pg from 'pg';

export const ROLES = {
  admin: 'tf_test_admin',
  hostile: 'tf_proto_hostile',
  diag: 'tf_proto_diag',
} as const;

/** Tabelas com *trigger* de registro (TEST_STRATEGY R3), na ordem da especificação. */
export const AUDITED_TABLES = [
  'jobs', 'job_schedules', 'job_prestart_evidence', 'worker_commit_probe', 'market_ingestion_runs', 'market_listings',
  'market_listing_changes', 'vehicle_catalog', 'market_run_metrics', 'market_feed_uploads', 'market_feed_rows', 'audit_events',
] as const;

/**
 * Tabelas da lista que só passam a existir com a migration 016 (PR 2b/2c). Enquanto não existirem, ficam sem *trigger*;
 * quando existirem, o provisionamento instala o *trigger* nelas como nas demais, e o teste da infraestrutura falha se
 * alguma tabela existente da lista ficar sem ele. Nenhuma outra tabela da lista pode faltar.
 */
export const AUDITED_TABLES_FROM_016 = ['job_prestart_evidence', 'worker_commit_probe'] as const;

export interface S02Provisioned {
  database: string;
  loginPassword: string;
  auditedTables: string[];
}

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`identificador inesperado: ${s}`);
  return `"${s}"`;
};

const PRIVILEGED = `rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls`;

export async function provisionS02(c: pg.Client): Promise<S02Provisioned> {
  const who = (await c.query(`SELECT current_user AS u, current_database() AS db,
      (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
      (SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user) AS cr`)).rows[0];
  if (!who.su && !who.cr) {
    throw new Error(`provisionamento S0.2: a credencial de TEST_DATABASE_URL (${who.u}) precisa de SUPERUSER ou CREATEROLE `
      + 'para criar as roles de teste tf_test_admin, tf_proto_hostile e tf_proto_diag (TEST_STRATEGY R3). '
      + 'Na CI, o usuário do serviço Postgres é superusuário; localmente: ALTER ROLE <usuário> CREATEROLE.');
  }
  const db = who.db as string;
  const me = who.u as string;
  const loginPassword = crypto.randomBytes(24).toString('base64url');

  // 1) Roles: criação idempotente; nunca reaproveita uma role privilegiada com o mesmo nome.
  for (const [name, login] of [[ROLES.admin, false], [ROLES.hostile, true], [ROLES.diag, true]] as const) {
    const ex = (await c.query(`SELECT ${PRIVILEGED} AS priv FROM pg_roles WHERE rolname = $1`, [name])).rows[0];
    if (ex?.priv) throw new Error(`provisionamento S0.2: a role existente ${name} tem atributo privilegiado; recusada`);
    const attrs = `${login ? 'LOGIN' : 'NOLOGIN'} NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`;
    // Role existente já foi conferida sem atributo privilegiado; só o LOGIN/NOLOGIN é reafirmado (com CREATEROLE, o
    // PostgreSQL 16 recusa repetir NOSUPERUSER, NOREPLICATION e NOBYPASSRLS).
    if (!ex) await c.query(`CREATE ROLE ${ident(name)} ${attrs}`);
    else await c.query(`ALTER ROLE ${ident(name)} ${login ? 'LOGIN' : 'NOLOGIN'}`);
    if (login) await c.query(`ALTER ROLE ${ident(name)} PASSWORD '${loginPassword}'`);
    else await c.query(`ALTER ROLE ${ident(name)} PASSWORD NULL`);
    // Configurações de role: zera as deste banco e as globais da role (setdatabase = 0), inclusive resíduo de execução interrompida.
    await c.query(`ALTER ROLE ${ident(name)} IN DATABASE ${ident(db)} RESET ALL`);
    await c.query(`ALTER ROLE ${ident(name)} RESET ALL`);
  }
  // A conexão de fixture usa a credencial administrativa e `SET ROLE tf_test_admin` (precisa de SET; INHERIT desnecessário).
  if (!who.su) {
    const v = Number((await c.query(`SELECT current_setting('server_version_num') AS v`)).rows[0].v);
    // PostgreSQL 16+: opções explícitas de concessão; 14/15: a pertença já permite SET ROLE.
    await c.query(`GRANT ${ident(ROLES.admin)} TO ${ident(me)}${v >= 160000 ? ' WITH SET TRUE, INHERIT FALSE' : ''}`);
  }
  // Padrões hostis SÓ em tf_proto_hostile (o tf_proto_diag fica sem nenhuma configuração).
  await c.query(`ALTER ROLE ${ident(ROLES.hostile)} IN DATABASE ${ident(db)} SET default_transaction_read_only = on`);
  await c.query(`ALTER ROLE ${ident(ROLES.hostile)} IN DATABASE ${ident(db)} SET default_transaction_isolation = 'serializable'`);

  // 2) Tabela de registro e *triggers* (SECURITY INVOKER: current_user é o da sessão que escreveu).
  await c.query(`CREATE TABLE public.test_write_audit (
      seq bigserial PRIMARY KEY,
      at timestamptz NOT NULL DEFAULT clock_timestamp(),
      session_role text NOT NULL DEFAULT session_user,
      current_role_name text NOT NULL DEFAULT current_user,
      application_name text,
      transaction_isolation text,
      transaction_read_only text,
      client_min_messages text,
      idle_in_transaction_session_timeout text,
      backend_pid int NOT NULL DEFAULT pg_backend_pid(),
      table_name text NOT NULL,
      operation text NOT NULL
    )`);
  await c.query(`CREATE FUNCTION public.tf_test_record_write() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER AS $$
      BEGIN
        INSERT INTO public.test_write_audit (application_name, transaction_isolation, transaction_read_only,
            client_min_messages, idle_in_transaction_session_timeout, table_name, operation)
        VALUES (current_setting('application_name'), current_setting('transaction_isolation'),
            current_setting('transaction_read_only'), current_setting('client_min_messages'),
            current_setting('idle_in_transaction_session_timeout'), TG_TABLE_NAME, TG_OP);
        RETURN NULL;
      END $$`);
  const existing = new Set((await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
    [AUDITED_TABLES as unknown as string[]])).rows.map((r) => r.tablename as string));
  const missing = AUDITED_TABLES.filter((t) => !existing.has(t) && !(AUDITED_TABLES_FROM_016 as readonly string[]).includes(t));
  if (missing.length) throw new Error(`provisionamento S0.2: tabelas da lista do R3 ausentes: ${missing.join(', ')}`);
  const audited: string[] = [];
  for (const t of AUDITED_TABLES) {
    if (!existing.has(t)) continue;
    await c.query(`CREATE TRIGGER tf_test_write_audit AFTER INSERT OR UPDATE OR DELETE ON public.${ident(t)}
        FOR EACH STATEMENT EXECUTE FUNCTION public.tf_test_record_write()`);
    audited.push(t);
  }

  // 3) Privilégios mínimos, refeitos a cada execução (o DROP SCHEMA … CASCADE apaga os anteriores).
  const all = [ROLES.admin, ROLES.hostile, ROLES.diag].map(ident).join(', ');
  await c.query(`GRANT USAGE ON SCHEMA public TO ${all}`);
  await c.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${all}`);
  await c.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${all}`);
  // Registro: as roles de teste só inserem (pelo *trigger*); leitura e limpeza só pela credencial administrativa.
  await c.query(`REVOKE ALL ON public.test_write_audit FROM ${all}`);
  await c.query(`GRANT INSERT ON public.test_write_audit TO ${all}`);
  await c.query(`REVOKE ALL ON SEQUENCE public.test_write_audit_seq_seq FROM ${all}`);
  await c.query(`GRANT USAGE ON SEQUENCE public.test_write_audit_seq_seq TO ${all}`);
  await c.query(`GRANT EXECUTE ON FUNCTION public.tf_test_record_write() TO ${all}`);

  return { database: db, loginPassword, auditedTables: audited };
}
