import dotenv from 'dotenv';
import path from 'node:path';
import pg from 'pg';
import { k14Setup } from '../support/k14-setup.js';
import { acquireClusterLock, releaseClusterLock } from '../support/s02-provision.js';
import { databaseOf, K14_ALLOWED_DATABASES } from '../support/test-databases.js';

/**
 * Setup da configuração K14 (TEST_STRATEGY, tabela K15/K14/MIG; N-06 antecipada na v3.6.10, V369-03): liga as
 * dependências reais ao núcleo `k14Setup` (ordem e limite de segurança documentados e testados lá).
 */
export default async function setup() {
  dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });
  const { teardown } = await k14Setup<pg.Client>({
    env: process.env,
    acquireLock: async (url) => { const l = await acquireClusterLock(url); l.on('error', () => {}); return l; },
    releaseLock: (l) => releaseClusterLock(l),
    connect: async (url) => {
      const c = new pg.Client({ connectionString: url, application_name: 'tf_test_k14_setup' });
      c.on('error', () => {});
      try { await c.connect(); } catch (e) { await c.end().catch(() => {}); throw e; }
      return c;
    },
    migrate: async (k14Url) => {
      // o migrate só roda contra um banco da lista fechada do K14 (nunca o K15 nem outro banco do cluster)
      if (!K14_ALLOWED_DATABASES.includes(databaseOf(k14Url))) throw new Error('K14: migrate recusado fora da lista fechada do K14');
      process.env.DATABASE_URL = k14Url;
      process.env.NODE_ENV = 'test';
      process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-test-secret';
      const { migrate } = await import('../../src/db/migrate.js');
      const { pool } = await import('../../src/db/pool.js');
      try { await migrate(() => {}); } finally { await pool.end(); }
    },
  });
  return teardown;
}
