import dotenv from 'dotenv';
import path from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';
import { resolveTestDatabases } from './tests/support/test-databases.js';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
// S0.2 (NV14): URL do K15 validada (nome exato do banco, diferente do K14); lança antes de qualquer teste.
const testDb = resolveTestDatabases(process.env).k15Url;
// F-5 Fase 2: rotas B1 reais nos testes HTTP usam o papel trf_app do banco descartável.
// A senha é temporária de teste e é (re)definida pelos testes que exercitam a fundação.
const testDbAppUrl = new URL(testDb);
testDbAppUrl.username = 'trf_app';
testDbAppUrl.password = 'f5-test-app';
const testDbApp = testDbAppUrl.toString();

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // S0.2 K14: os testes da configuração sem o índice da 015 rodam só por vitest.k14.config.ts (processo e banco próprios).
    exclude: [...configDefaults.exclude, 'tests/k14/**'],
    globalSetup: ['tests/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 20000,
    // Os testes SEMPRE usam o banco de teste — nunca o de desenvolvimento.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDb,
      DATABASE_URL_APP: testDbApp,
      JWT_SECRET: 'test-secret-test-secret-test-secret-test-secret',
      STORAGE_LOCAL_DIR: './storage-test',
      LOG_LEVEL: 'silent',
      MAIL_DRIVER: 'memory',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
    },
  },
});
