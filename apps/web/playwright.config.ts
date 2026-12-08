import { defineConfig } from '@playwright/test';

// Fase 6 (E6b): testes E2E do fluxo de aceite (cadastro → contato → lead → venda).
// Pré-requisitos para rodar:
//   - PostgreSQL com o schema migrado e o seed DEMO aplicado (ex.: `npm run migrate && npm run seed`);
//   - `DATABASE_URL` e `JWT_SECRET` exportados (os mesmos do job `responsive` do CI).
// Se API e web já estiverem rodando (`npm run dev:api` + `npm run dev:web`), os servidores
// são reaproveitados; senão o Playwright os sobe sozinho (webServer abaixo).
// O Chromium é instalado com `npx playwright install --with-deps chromium` (o job `e2e` do CI faz isso).
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
  },
  webServer: [
    {
      command: 'npm run dev:api',
      url: 'http://localhost:4000/api/health',
      reuseExistingServer: true,
      timeout: 120_000,
      cwd: '../..',
    },
    {
      command: 'npm run dev:web',
      url: 'http://localhost:5173',
      reuseExistingServer: true,
      timeout: 120_000,
      cwd: '../..',
    },
  ],
});
