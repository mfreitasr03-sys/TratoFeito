import dotenv from 'dotenv';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });
const testDb = process.env.TEST_DATABASE_URL ?? 'postgres://tratofeito:tratofeito_dev@localhost:5432/tratofeito_test';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 20000,
    // Os testes SEMPRE usam o banco de teste — nunca o de desenvolvimento.
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDb,
      JWT_SECRET: 'test-secret-test-secret-test-secret-test-secret',
      STORAGE_LOCAL_DIR: './storage-test',
      LOG_LEVEL: 'silent',
      MAIL_DRIVER: 'memory',
      STRIPE_SECRET_KEY: '',
      STRIPE_WEBHOOK_SECRET: '',
    },
  },
});
