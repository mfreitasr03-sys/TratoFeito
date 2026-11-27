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
