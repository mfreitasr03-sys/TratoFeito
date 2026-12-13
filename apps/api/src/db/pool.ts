import pg from 'pg';
import { env } from '../config/env.js';
import { assertAppIdentity, queryAppIdentity } from './app-identity.js';

// Retorna bigint (centavos) como number — valores monetários cabem com folga em 2^53.
pg.types.setTypeParser(20, (v) => Number(v));
// numeric (médias) como number
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 10 });

export type Queryable = Pick<pg.Pool, 'query'>;

export async function query<T = any>(text: string, params: unknown[] = [], db: Queryable = pool): Promise<T[]> {
  const res = await db.query(text, params as any[]);
  return res.rows as T[];
}

export async function one<T = any>(text: string, params: unknown[] = [], db: Queryable = pool): Promise<T | null> {
  const rows = await query<T>(text, params, db);
  return rows[0] ?? null;
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  // S0.2 TW1 (AF12): um ROLLBACK que falha descarta a conexão (nunca volta ao pool com estado desconhecido) e o erro
  // original é preservado (o do ROLLBACK não o mascara).
  let discard = false;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    client.release(discard);
  }
}

// ---------------------------------------------------------------------------
// Fundação RLS (F-1/F-2): pool do papel de runtime trf_app e contexto de tenant.
// O legado continua no `pool` (dono) até a migração gradual (F-6); código novo das
// 5 tabelas B1 só acessa via withTenant, nunca pelo pool dono.
// ---------------------------------------------------------------------------

/** true quando a credencial de runtime (DATABASE_URL_APP) está configurada no ambiente. */
export const poolAppConfigured = Boolean(env.DATABASE_URL_APP);

/**
 * Pool de runtime (trf_app). Sem DATABASE_URL_APP ele NÃO aponta para o legado: usa um
 * destino inalcançável, para que uso direto acidental falhe em vez de executar com a
 * credencial do dono. O health declara "fallback" sem consultar este pool e withTenant
 * recusa rodar nesse estado.
 */
export const poolApp = new pg.Pool({
  connectionString: env.DATABASE_URL_APP ?? 'postgresql://127.0.0.1:1/trf_app_unconfigured',
  max: 5,
  connectionTimeoutMillis: env.DATABASE_URL_APP ? undefined : 250,
});

/**
 * Cache da identidade efetiva de DATABASE_URL_APP (Fase 5): sucesso vale por um TTL
 * curto (APP_IDENTITY_CACHE_TTL_MS, padrão 60 s) e depois a próxima transação
 * reverifica — membership/bypass concedido após o boot não fica invisível para
 * sempre. Verificações concorrentes compartilham uma única consulta (single-flight)
 * e uma geração impede que o resultado de uma verificação antiga sobrescreva o
 * estado definido por uma mais nova (corrida health × withTenant). Falha nunca
 * fica cacheada.
 */
let appIdentityCache: { expiresAt: number } | null = null;
let appIdentityInFlight: Promise<void> | null = null;
let appIdentityGeneration = 0;

function appIdentityCacheTtlMs(): number {
  const value = Number(process.env.APP_IDENTITY_CACHE_TTL_MS);
  return Number.isInteger(value) && value > 0 ? value : 60_000;
}

function startAppIdentityCheck(): Promise<void> {
  if (appIdentityInFlight) return appIdentityInFlight;
  const generation = ++appIdentityGeneration;
  const check: Promise<void> = assertAppIdentity(poolApp).then(
    () => {
      if (generation === appIdentityGeneration) {
        appIdentityCache = { expiresAt: Date.now() + appIdentityCacheTtlMs() };
      }
    },
    (e: unknown) => {
      if (generation === appIdentityGeneration) appIdentityCache = null;
      throw e;
    },
  ).finally(() => {
    if (appIdentityInFlight === check) appIdentityInFlight = null;
  });
  appIdentityInFlight = check;
  return check;
}

/**
 * Verifica a identidade efetiva de DATABASE_URL_APP.
 * - ausente: retorna "fallback" (legado pode subir; B1 indisponível);
 * - configurada e correta: "ok";
 * - configurada e errada/inacessível: lança (fail-closed).
 * Com `cache`, um sucesso dentro do TTL é reutilizado por withTenant; expirado,
 * reverifica. Sem `cache` (boot), sempre verifica — juntando-se a uma verificação
 * já em andamento, se houver.
 */
export async function verifyPoolAppIdentity(options: { cache?: boolean } = {}): Promise<'ok' | 'fallback'> {
  if (!poolAppConfigured) return 'fallback';
  if (options.cache && appIdentityCache && appIdentityCache.expiresAt > Date.now()) {
    return 'ok';
  }
  await startAppIdentityCheck();
  return 'ok';
}

/** Estado para o health, sem lançar: distingue ausente, correta e errada/inacessível. */
export async function poolAppHealth(): Promise<'ok' | 'fallback' | 'error'> {
  if (!poolAppConfigured) return 'fallback';
  // Health reflete o estado atual: junta-se a uma verificação em andamento ou
  // consulta de novo, atualizando o cache somente se nenhuma verificação mais
  // nova tiver começado entretanto.
  if (appIdentityInFlight) {
    try {
      await appIdentityInFlight;
      return 'ok';
    } catch {
      return 'error';
    }
  }
  const generation = ++appIdentityGeneration;
  try {
    const assessment = await queryAppIdentity(poolApp);
    if (generation === appIdentityGeneration) {
      appIdentityCache = assessment.ok
        ? { expiresAt: Date.now() + appIdentityCacheTtlMs() }
        : null;
    }
    return assessment.ok ? 'ok' : 'error';
  } catch {
    if (generation === appIdentityGeneration) appIdentityCache = null;
    return 'error';
  }
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Higiene do callback de withTenant: ele recebe um client já dentro da transação e com o
 * contexto setado. Controle transacional próprio (BEGIN/COMMIT/ROLLBACK/SAVEPOINT...),
 * SET de sessão, set_config(..., false), troca do contexto app.current_* e desligar
 * row_security são recusados antes de chegar ao banco; liberar o client também.
 * SET LOCAL de outros parâmetros continua permitido. Ao final, o contexto é conferido
 * antes do COMMIT. Isto é proteção contra acidente em código confiável, não sandbox SQL:
 * SQL montado dinamicamente continua proibido pela guarda estática e por revisão.
 */
const FORBIDDEN_CALLBACK_SQL =
  /^\s*(begin|start\s+transaction|commit|end|rollback|savepoint|release\s+savepoint|discard|reset|set\s+(?!local\b)|prepare\s+transaction)/i;
const SESSION_SET_CONFIG = /\bset_config\s*\([^)]*,\s*false\s*\)/i;
const TENANT_CONTEXT_CHANGE =
  /\bset_config\s*\(\s*['"]app\.current_(store|user)_id['"]/i;
const ROW_SECURITY_OFF =
  /\brow_security\s*(?:=|\bto\b)\s*['"]?off\b|\bset_config\s*\(\s*['"]row_security['"]\s*,\s*['"]off['"]/i;

/** Remove comentários só no início, para `/* x *\/ COMMIT` não escapar da higiene. */
function stripLeadingSqlComments(text: string): string {
  let rest = text;
  for (;;) {
    rest = rest.replace(/^\s+/, '');
    if (rest.startsWith('--')) {
      const end = rest.indexOf('\n');
      rest = end < 0 ? '' : rest.slice(end + 1);
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = rest.indexOf('*/', 2);
      if (end < 0) return rest;
      rest = rest.slice(end + 2);
      continue;
    }
    return rest;
  }
}

export function assertTenantCallbackSql(sql: unknown): void {
  const text = typeof sql === 'string'
    ? sql
    : (sql as { text?: unknown } | null)?.text;
  if (typeof text !== 'string') return;
  const head = stripLeadingSqlComments(text);
  if (FORBIDDEN_CALLBACK_SQL.test(head) || SESSION_SET_CONFIG.test(text)
    || TENANT_CONTEXT_CHANGE.test(text) || ROW_SECURITY_OFF.test(text)
    || /^\s*set\s+local\s+(?:app\.current_(store|user)_id|row_security)\b/i.test(head)
    || /;\s*(?:--.*\n|\/\*[\s\S]*?\*\/\s*)*(begin|commit|rollback|end|savepoint|discard|reset|set\s+(?!local\b))/i.test(text)) {
    throw new Error('withTenant: callback não pode controlar transação nem setar estado de sessão');
  }
}

interface TenantClientGuard {
  client: pg.PoolClient;
  revoke: () => void;
}

function guardTenantClient(client: pg.PoolClient): TenantClientGuard {
  let active = true;
  const assertActive = () => {
    if (!active) throw new Error('withTenant: client revogado ao fim da transação');
  };
  const guarded = new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === 'release') {
        return () => {
          assertActive();
          throw new Error('withTenant: callback não pode liberar o client');
        };
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          assertActive();
          if (prop === 'query') assertTenantCallbackSql(args[0]);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      assertActive();
      return value;
    },
    set(_target, _prop, _value) {
      assertActive();
      throw new Error('withTenant: callback não pode alterar o client');
    },
  });
  return {
    client: guarded,
    revoke: () => { active = false; },
  };
}

/**
 * Executa `fn` numa transação do pool dado com o contexto de tenant setado via
 * set_config(..., is_local=true) — equivalente parametrizado do SET LOCAL: vive só na
 * transação, morre no COMMIT/ROLLBACK e nunca vaza para a próxima transação da conexão.
 * O contexto vem sempre do backend autenticado (requireStore), nunca do cliente.
 */
export async function withTenantOnPool<T>(
  tenantPool: pg.Pool,
  storeId: string,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(storeId) || !UUID_RE.test(userId)) {
    throw new Error('withTenant: storeId/userId devem ser UUIDs válidos');
  }
  const client = await tenantPool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('app.current_store_id', $1, true), set_config('app.current_user_id', $2, true)",
      [storeId, userId],
    );
    const guard = guardTenantClient(client);
    let out: T;
    try {
      out = await fn(guard.client);
    } finally {
      // Revoga inclusive referências retidas ao client ou a client.query: depois da
      // transação, a conexão pode voltar ao pool para outro tenant.
      guard.revoke();
    }
    const ctx = await client.query(
      "SELECT current_setting('app.current_store_id', true) AS store_id, current_setting('app.current_user_id', true) AS user_id",
    );
    if (ctx.rows[0]?.store_id !== storeId || ctx.rows[0]?.user_id !== userId) {
      throw new Error('withTenant: callback alterou o contexto de tenant');
    }
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw e;
  } finally {
    client.release(discard);
  }
}

/**
 * Transação com contexto de tenant no poolApp (trf_app). Fail-closed: sem DATABASE_URL_APP
 * configurada, ou com identidade efetiva diferente de trf_app, recusa em vez de executar
 * com credencial que desviaria do RLS.
 */
export async function withTenant<T>(
  storeId: string,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!poolAppConfigured) {
    throw new Error('withTenant: DATABASE_URL_APP não configurada (credencial trf_app ausente)');
  }
  await verifyPoolAppIdentity({ cache: true });
  return withTenantOnPool(poolApp, storeId, userId, fn);
}
