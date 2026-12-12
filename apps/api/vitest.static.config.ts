import { defineConfig } from 'vitest/config';

/**
 * B0-D2 — configuração do Vitest sem banco para os testes estáticos de inventário de rotas B2B e guardas F-5.
 *
 * A configuração padrão (`vitest.config.ts`) tem `globalSetup` e avalia `resolveTestDatabases(...)` no
 * carregamento, exigindo PostgreSQL vivo — inclusive para um único arquivo estático. Esta variante não tem
 * `globalSetup` nem `DATABASE_URL`: só `tests/b0-inventory.test.ts`, que lê arquivos-fonte e analisa a AST
 * (nunca importa os módulos de rota, nunca toca em banco). Usada pelo job `inventory` do CI via
 * `npm run test:b0-inventory -w @tratofeito/api`.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/b0-inventory.test.ts', 'tests/f5-guards.test.ts'],
  },
});
