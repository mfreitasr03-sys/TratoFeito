import dotenv from 'dotenv';
import path from 'node:path';
import { defineConfig } from 'vitest/config';
import { resolveTestDatabases } from './tests/support/test-databases.js';

/**
 * Configuração K14 da S0.2 (TEST_STRATEGY, "Duas configurações de banco isoladas"): banco próprio e descartável
 * (TF_TEST_K14_DATABASE, default `tratofeito_s02_k14_test`), processo próprio (`npm run test:k14`, depois da suíte
 * principal), todas as migrations e SEM o índice da 015 (`tests/k14/global-setup.ts`). Só os testes de `tests/k14/`.
 * A URL do K14 é derivada da do K15 trocando só o nome do banco, validada por `resolveTestDatabases` (lança aqui,
 * antes de qualquer teste, se o nome do K14 colidir com o do K15 ou for inválido).
 */
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
const dbs = resolveTestDatabases(process.env);

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/k14/**/*.test.ts'],
    globalSetup: ['tests/k14/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: dbs.k14Url,
      TF_S02_DB_CONFIG: 'K14',
      TF_S02_EXPECTED_DATABASE: dbs.k14,
      JWT_SECRET: 'test-secret-test-secret-test-secret-test-secret',
      STORAGE_LOCAL_DIR: './storage-test',
      LOG_LEVEL: 'silent',
      MAIL_DRIVER: 'memory',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
    },
  },
});
