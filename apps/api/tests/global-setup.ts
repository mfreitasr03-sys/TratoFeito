import dotenv from 'dotenv';
import path from 'node:path';
import pg from 'pg';
import type { GlobalSetupContext } from 'vitest/node';
import { resolveTestDatabases } from './support/test-databases.js';
import { acquireClusterLock, cleanupSteps, deactivateOwnedAt, errorAfterSetupFailure, provisionS02, releaseClusterLock, runCleanup } from './support/s02-provision.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Provisionamento de teste da S0.2 (PR 2a): banco, senha aleatória das roles de teste com LOGIN e tabelas auditadas. */
    s02: { database: string; loginPassword: string; auditedTables: string[] };
  }
}

/** Recria o schema do banco de teste, aplica as migrations e provisiona as roles e o registro da S0.2 antes da suíte. */
export default async function setup({ provide }: GlobalSetupContext) {
  dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
  // S0.2 (NV14): guard por nome exato. A suíte principal (K15) só roda no banco configurado (TF_TEST_K15_DATABASE,
  // default tratofeito_test), nunca no do K14; a validação lança antes da trava e de qualquer DROP SCHEMA.
  const url = resolveTestDatabases(process.env).k15Url;
  if (!/test/.test(new URL(url).pathname)) throw new Error('TEST_DATABASE_URL deve apontar para um banco de teste');
  // S0.2 (PR2A-05): trava por cluster antes de qualquer alteração; mantida até o teardown.
  const lock = await acquireClusterLock(url);
  // queda da conexão da trava: não derruba o processo aqui; o teardown (releaseClusterLock) falha explicitamente
  lock.on('error', () => {});
  const release = () => releaseClusterLock(lock);
  // PR2A2-04: só as roles criadas ou validadas por esta execução podem ser desativadas na limpeza
  const owned = new Set<string>();
  try {
    return await setupWithLock(url, provide, release, owned);
  } catch (e) {
    // falha no meio do setup: tenta a limpeza inteira (credenciais desta execução e trava) e preserva todos os erros
    throw await errorAfterSetupFailure(e, cleanupSteps(() => deactivateOwnedAt(url, owned), release, owned));
  }
}

async function setupWithLock(url: string, provide: GlobalSetupContext['provide'], release: () => Promise<void>, owned: Set<string>) {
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
    provide('s02', await provisionS02(a, owned));
    // F-5 Fase 2: credencial descartável de trf_app para as rotas B1 reais da suíte
    // HTTP (vitest.config.ts deriva DATABASE_URL_APP do banco K15 validado). O grant
    // em test_write_audit evita que o trigger S0.2 mascare a policy/auditoria B1.
    await a.query(`ALTER ROLE trf_app PASSWORD 'f5-test-app'`);
    await a.query(
      `DO $$ BEGIN
         IF to_regclass('public.test_write_audit') IS NOT NULL THEN
           GRANT INSERT ON public.test_write_audit TO trf_app;
           GRANT USAGE ON SEQUENCE public.test_write_audit_seq_seq TO trf_app;
         END IF;
       END $$`,
    );
  } finally {
    await a.end();
  }
  // Teardown (PR2A-06, PR2A2-05, PR2A4-03): desativa as credenciais temporárias desta execução e libera a trava do
  // cluster; as duas etapas sempre rodam, e qualquer falha (inclusive a perda da trava) faz o teardown falhar com
  // todas as falhas visíveis.
  return () => runCleanup(cleanupSteps(() => deactivateOwnedAt(url, owned), release, owned));
}
