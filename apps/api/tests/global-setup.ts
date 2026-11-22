import dotenv from 'dotenv';
import path from 'node:path';
import pg from 'pg';
import type { GlobalSetupContext } from 'vitest/node';
import { acquireClusterLock, deactivateLoginRoles, provisionS02 } from './support/s02-provision.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Provisionamento de teste da S0.2 (PR 2a): banco, senha aleatória das roles de teste com LOGIN e tabelas auditadas. */
    s02: { database: string; loginPassword: string; auditedTables: string[] };
  }
}

/** Recria o schema do banco de teste, aplica as migrations e provisiona as roles e o registro da S0.2 antes da suíte. */
export default async function setup({ provide }: GlobalSetupContext) {
  dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://tratofeito:tratofeito_dev@localhost:5432/tratofeito_test';
  if (!/test/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL deve apontar para um banco de teste');
  // S0.2 (PR2A-05): trava por cluster antes de qualquer alteração; mantida até o teardown.
  const lock = await acquireClusterLock(url);
  lock.on('error', () => {}); // queda da conexão: a trava some com ela; o erro aparece nas próprias suítes
  const release = async () => { await lock.end().catch(() => {}); };
  try {
    return await setupWithLock(url, provide, release);
  } catch (e) {
    // falha no meio do setup: não deixa credencial temporária ativa
    const t = new pg.Client({ connectionString: url, application_name: 'tf_test_provision' });
    await t.connect().then(() => deactivateLoginRoles(t)).catch(() => {}).finally(() => t.end().catch(() => {}));
    await release();
    throw e;
  }
}

async function setupWithLock(url: string, provide: GlobalSetupContext['provide'], release: () => Promise<void>) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
  process.env.DATABASE_URL = url;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-test-secret';
  const { migrate } = await import('../src/db/migrate.js');
  const { pool } = await import('../src/db/pool.js');
  await migrate(() => {});
  await pool.end();
  // S0.2 (PR 2a; V3622-01 e V3622-02): roles, registro e privilégios, DEPOIS do migrate(), a cada execução.
  const a = new pg.Client({ connectionString: url, application_name: 'tf_test_provision' });
  await a.connect();
  try {
    provide('s02', await provisionS02(a));
  } finally {
    await a.end();
  }
  // Teardown (PR2A-06): desativa as credenciais temporárias e libera a trava do cluster.
  return async () => {
    const t = new pg.Client({ connectionString: url, application_name: 'tf_test_provision' });
    try {
      await t.connect();
      await deactivateLoginRoles(t);
    } finally {
      await t.end().catch(() => {});
      await release();
    }
  };
}
