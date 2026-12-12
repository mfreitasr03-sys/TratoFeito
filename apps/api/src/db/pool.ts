import pg from 'pg';
import { env } from '../config/env.js';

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
 * Pool de runtime (trf_app). Sem DATABASE_URL_APP ele aponta para a mesma URL do legado só
 * para a API subir e o health declarar o estado — withTenant recusa rodar nesse fallback.
 */
export const poolApp = new pg.Pool({
  connectionString: env.DATABASE_URL_APP ?? env.DATABASE_URL,
  max: 5,
});

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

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

/**
 * Transação com contexto de tenant no poolApp (trf_app). Fail-closed: sem DATABASE_URL_APP
 * configurada, recusa em vez de executar com a credencial do dono (que desviaria do RLS).
 */
export async function withTenant<T>(
  storeId: string,
  userId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  if (!poolAppConfigured) {
    throw new Error('withTenant: DATABASE_URL_APP não configurada (credencial trf_app ausente)');
  }
  return withTenantOnPool(poolApp, storeId, userId, fn);
}
