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
 * não fica no repositório nem na CI, e só vai ao servidor como verificador SCRAM. No fim da suíte, as roles com LOGIN
 * voltam a NOLOGIN sem senha. Uma trava por cluster impede duas execuções simultâneas. Nenhuma das roles tem atributo privilegiado; se já existir uma role com
 * esse nome e algum atributo privilegiado, o provisionamento falha em vez de reutilizá-la.
 */
import crypto from 'node:crypto';
import pg from 'pg';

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

/**
 * Verificador SCRAM-SHA-256 calculado no cliente (RFC 5802/7677; formato do PostgreSQL). O servidor guarda o
 * verificador como recebido, e a senha em texto nunca é enviada: nem o log do servidor (`log_statement`) nem o
 * `pg_stat_statements` a veem (PR2A-06). A senha é base64url (ASCII), para a qual o SASLprep é a identidade.
 */
export function scramVerifier(password: string, iterations = 4096): string {
  const salt = crypto.randomBytes(16);
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (k: Buffer, m: string) => crypto.createHmac('sha256', k).update(m).digest();
  const storedKey = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * Trava de execução por **cluster** (PR2A-05): as roles são globais no cluster e a senha muda a cada execução, então
 * duas execuções simultâneas da suíte no mesmo cluster (mesmo em bancos diferentes) se atrapalhariam. Como as travas
 * consultivas do PostgreSQL valem por banco, a trava é tomada **sempre** no banco de manutenção `postgres`
 * (`CLUSTER_LOCK_DATABASE`), numa conexão própria mantida até o fim da suíte; a suíte principal e a K14 usam a mesma
 * chave e o mesmo banco. Uma segunda execução falha na hora, com mensagem explícita, em vez de esperar ou de trocar a
 * senha da primeira. **Banco fixo (PR 2c-1, A-4):** `TF_TEST_LOCK_DATABASE` deixou de existir — com ela, execuções com
 * valores diferentes no mesmo cluster não se excluíam (PR2A2-05). Se ainda estiver definida com valor diferente de
 * `postgres`, `assertClusterLockDatabase` lança antes de qualquer conexão. Se o processo morrer, a conexão cai e o
 * servidor libera a trava. Se a conexão da trava cair durante a suíte, o teardown falha explicitamente
 * (`releaseClusterLock`), porque a exclusão deixou de valer no meio da execução.
 */
export const CLUSTER_LOCK = [0x54460002, 2] as const;
/** Banco de manutenção onde a trava por cluster é tomada; fixo (não configurável). */
export const CLUSTER_LOCK_DATABASE = 'postgres';

/** Recusa a antiga configuração do banco da trava, se ainda presente com valor diferente de `postgres`. */
export function assertClusterLockDatabase(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const v = env.TF_TEST_LOCK_DATABASE;
  if (v !== undefined && v !== CLUSTER_LOCK_DATABASE) {
    throw new Error(`provisionamento S0.2: TF_TEST_LOCK_DATABASE=${JSON.stringify(v)} recusada; a trava por cluster usa sempre `
      + `o banco "${CLUSTER_LOCK_DATABASE}" (a variável não é mais suportada: remova-a do ambiente)`);
  }
}

/** Dependências da aquisição (injetáveis para os testes de `tests/s02-cluster-lock.test.ts`). */
export interface ClusterLockDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  newClient(config: pg.ClientConfig): pg.Client;
}
const realLockDeps: ClusterLockDeps = { get env() { return process.env; }, newClient: (config) => new pg.Client(config) };

export async function acquireClusterLock(adminUrl: string, key: readonly [number, number] = CLUSTER_LOCK,
  deps: ClusterLockDeps = realLockDeps): Promise<pg.Client> {
  assertClusterLockDatabase(deps.env); // antes de qualquer conexão
  const u = new URL(adminUrl);
  u.pathname = `/${CLUSTER_LOCK_DATABASE}`;
  const c = deps.newClient({ connectionString: u.toString(), application_name: 'tf_test_cluster_lock' });
  try {
    await c.connect();
  } catch (e) {
    throw new Error(`provisionamento S0.2: não foi possível conectar ao banco de manutenção ${CLUSTER_LOCK_DATABASE} para a `
      + `trava de execução por cluster: ${(e as Error).message}`);
  }
  let ok: unknown;
  try {
    ok = (await c.query('SELECT pg_try_advisory_lock($1, $2) AS ok', [...key])).rows[0]?.ok;
  } catch (e) {
    // a consulta falhou com a conexão aberta: encerra a conexão e relança o erro original; se o encerramento também
    // falhar, os dois erros ficam explícitos (o original primeiro)
    try { await c.end(); } catch (endErr) {
      throw new AggregateError([e, endErr], `provisionamento S0.2: a consulta da trava por cluster falhou (${(e as Error)?.message}) `
        + `e o encerramento da conexão também (${(endErr as Error)?.message})`);
    }
    throw e;
  }
  if (!ok) {
    await c.end().catch(() => {});
    throw new Error('provisionamento S0.2: outra execução da suíte está em andamento neste cluster PostgreSQL '
      + '(as roles de teste são globais no cluster); aguarde o fim dela ou use outro cluster');
  }
  return c;
}

/**
 * Libera a trava e fecha a conexão dela. Falha explicitamente se a conexão tiver caído ou se a trava não estiver mais
 * detida por ela (PR2A2-05): nesse caso a exclusão entre execuções deixou de valer durante a suíte.
 */
export async function releaseClusterLock(c: pg.Client, key: readonly [number, number] = CLUSTER_LOCK): Promise<void> {
  let held: boolean;
  try {
    held = (await c.query('SELECT pg_advisory_unlock($1, $2) AS ok', [...key])).rows[0].ok === true;
  } catch (e) {
    await c.end().catch(() => {});
    throw new Error('provisionamento S0.2: a conexão da trava por cluster caiu durante a suíte; a exclusão entre execuções '
      + `deixou de valer (${(e as Error).message})`);
  }
  await c.end().catch(() => {});
  if (!held) throw new Error('provisionamento S0.2: a trava por cluster não estava mais detida no fim da suíte');
}

/**
 * Cria a role se não existir, de forma segura sob concorrência (a criação simultânea por outra sessão é tratada
 * como "já existe"), e recusa reutilizar uma role homônima com atributo privilegiado ou com qualquer pertença a
 * outra role (PR2A-07). Reafirma só LOGIN/NOLOGIN (com CREATEROLE, o PostgreSQL 16 recusa repetir NOSUPERUSER,
 * NOREPLICATION e NOBYPASSRLS).
 */
export async function ensureRole(c: pg.Client, name: string, login: boolean): Promise<void> {
  const check = async () => (await c.query(`SELECT ${PRIVILEGED} AS priv, rolcanlogin AS login,
      EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS member_of
    FROM pg_roles r WHERE rolname = $1`, [name])).rows[0] as { priv: boolean; login: boolean; member_of: boolean } | undefined;
  let ex = await check();
  if (!ex) {
    try {
      await c.query(`CREATE ROLE ${ident(name)} ${login ? 'LOGIN' : 'NOLOGIN'} NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code !== '42710' && code !== '23505') throw e; // criada por outra sessão entre a conferência e o CREATE
    }
    ex = await check();
    if (!ex) throw new Error(`provisionamento S0.2: a role ${name} não existe depois da criação`);
  }
  if (ex.priv) throw new Error(`provisionamento S0.2: a role existente ${name} tem atributo privilegiado; recusada`);
  if (ex.member_of) throw new Error(`provisionamento S0.2: a role existente ${name} é membro de outra role; recusada`);
  if (ex.login !== login) await c.query(`ALTER ROLE ${ident(name)} ${login ? 'LOGIN' : 'NOLOGIN'}`);
}

export interface RoleNames { admin: string; hostile: string; diag: string }

/**
 * Roles e configurações (V3622-01). A senha das roles com LOGIN vai só como verificador SCRAM. Cada role só entra em
 * `owned` depois de criada ou validada por `ensureRole` (PR2A2-04): a limpeza nunca toca em role homônima recusada.
 * `roles` só é trocado nos testes do próprio provisionamento.
 */
export async function provisionRoles(c: pg.Client, db: string, loginPassword: string,
  opts: { roles?: RoleNames; owned?: Set<string> } = {}): Promise<void> {
  const roles = opts.roles ?? ROLES;
  for (const [name, login] of [[roles.admin, false], [roles.hostile, true], [roles.diag, true]] as const) {
    await ensureRole(c, name, login);
    opts.owned?.add(name);
    await c.query(`ALTER ROLE ${ident(name)} PASSWORD ${login ? `'${scramVerifier(loginPassword)}'` : 'NULL'}`);
    // Configurações de role: zera as deste banco e as globais da role (setdatabase = 0), inclusive resíduo de execução interrompida.
    await c.query(`ALTER ROLE ${ident(name)} IN DATABASE ${ident(db)} RESET ALL`);
    await c.query(`ALTER ROLE ${ident(name)} RESET ALL`);
  }
  // Padrões hostis SÓ em tf_proto_hostile (o tf_proto_diag fica sem nenhuma configuração).
  await c.query(`ALTER ROLE ${ident(roles.hostile)} IN DATABASE ${ident(db)} SET default_transaction_read_only = on`);
  await c.query(`ALTER ROLE ${ident(roles.hostile)} IN DATABASE ${ident(db)} SET default_transaction_isolation = 'serializable'`);
}

/**
 * Desativação das credenciais temporárias no fim da suíte (PR2A-06): as roles com LOGIN **criadas ou validadas por esta
 * execução** (`owned`; PR2A2-04) voltam a NOLOGIN e ficam sem senha. Role homônima recusada não está em `owned` e não é
 * tocada, inclusive quando o setup falha. Idempotente; a execução seguinte as reativa com senha nova.
 */
export async function deactivateOwned(c: pg.Client, owned: ReadonlySet<string>, roles: RoleNames = ROLES): Promise<void> {
  for (const name of [roles.hostile, roles.diag]) {
    if (!owned.has(name)) continue;
    const ex = (await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount;
    if (ex) await c.query(`ALTER ROLE ${ident(name)} NOLOGIN PASSWORD NULL`);
  }
}

/** Desativa, por uma conexão própria, as credenciais das roles desta execução (`owned`). */
export async function deactivateOwnedAt(url: string, owned: ReadonlySet<string>): Promise<void> {
  const t = new pg.Client({ connectionString: url, application_name: 'tf_test_provision' });
  try {
    await t.connect();
    await deactivateOwned(t, owned);
  } finally {
    await t.end().catch(() => {});
  }
}

export interface CleanupStep { name: string; run: () => Promise<void> }

/**
 * Limpeza obrigatória da suíte (PR2A4-03): executa TODAS as etapas, mesmo que alguma falhe, e só termina sem erro se
 * todas tiverem terminado. Se alguma falhar, lança um `AggregateError` com um erro por etapa (com a causa original em
 * `cause`) e uma mensagem que nomeia cada etapa que falhou, para que nenhuma falha esconda outra.
 */
export async function runCleanup(steps: CleanupStep[]): Promise<void> {
  const errors: Error[] = [];
  for (const st of steps) {
    try {
      await st.run();
    } catch (e) {
      const cause = e instanceof Error ? e : new Error(String(e));
      errors.push(new Error(`${st.name}: ${cause.message}`, { cause }));
    }
  }
  if (errors.length) {
    throw new AggregateError(errors, `provisionamento S0.2: limpeza incompleta (${errors.length} de ${steps.length} etapas falharam): `
      + errors.map((e) => e.message).join(' | '));
  }
}

/** Etapas da limpeza: credenciais primeiro (para outra execução nunca começar com elas ativas), trava depois. */
export function cleanupSteps(deactivate: () => Promise<void>, release: () => Promise<void>, owned: ReadonlySet<string>): CleanupStep[] {
  const names = [...owned].join(', ') || 'nenhuma';
  return [
    { name: `desativação das credenciais temporárias falhou (roles desta execução: ${names}; podem continuar com LOGIN)`, run: deactivate },
    { name: 'liberação da trava por cluster falhou', run: release },
  ];
}

/** Falha do setup: tenta a limpeza inteira e devolve um erro que preserva a falha original e as da limpeza. */
export async function errorAfterSetupFailure(original: unknown, steps: CleanupStep[]): Promise<unknown> {
  try {
    await runCleanup(steps);
    return original;
  } catch (cleanupErr) {
    const o = original instanceof Error ? original : new Error(String(original));
    return new AggregateError([o, cleanupErr], `provisionamento S0.2: o setup falhou (${o.message}) e a limpeza também: ${(cleanupErr as Error).message}`);
  }
}

export async function provisionS02(c: pg.Client, owned?: Set<string>): Promise<S02Provisioned> {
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

  // 1) Roles: criação idempotente e segura sob concorrência; nunca reaproveita role privilegiada ou com pertenças.
  await provisionRoles(c, db, loginPassword, { owned });
  // A conexão de fixture usa a credencial administrativa e `SET ROLE tf_test_admin` (precisa de SET; INHERIT desnecessário).
  if (!who.su) {
    const v = Number((await c.query(`SELECT current_setting('server_version_num') AS v`)).rows[0].v);
    // PostgreSQL 16+: opções explícitas de concessão; 14/15: a pertença já permite SET ROLE.
    await c.query(`GRANT ${ident(ROLES.admin)} TO ${ident(me)}${v >= 160000 ? ' WITH SET TRUE, INHERIT FALSE' : ''}`);
  }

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
  const missing = AUDITED_TABLES.filter((t) => !existing.has(t));
  if (missing.length) throw new Error(`provisionamento S0.2: tabelas da lista do R3 ausentes: ${missing.join(', ')}`);
  const audited: string[] = [];
  for (const t of AUDITED_TABLES) {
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
  // INSERT só nas colunas que o *trigger* grava: as roles não conseguem forjar session_role, current_role_name, seq,
  // backend_pid nem o instante (PR2A-09); essas colunas vêm dos DEFAULT, avaliados na sessão que escreveu.
  await c.query(`GRANT INSERT (application_name, transaction_isolation, transaction_read_only, client_min_messages,
      idle_in_transaction_session_timeout, table_name, operation) ON public.test_write_audit TO ${all}`);
  await c.query(`REVOKE ALL ON SEQUENCE public.test_write_audit_seq_seq FROM ${all}`);
  await c.query(`GRANT USAGE ON SEQUENCE public.test_write_audit_seq_seq TO ${all}`);
  await c.query(`GRANT EXECUTE ON FUNCTION public.tf_test_record_write() TO ${all}`);

  return { database: db, loginPassword, auditedTables: audited };
}
