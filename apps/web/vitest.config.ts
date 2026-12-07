import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Testes unitários do front (Fase 6, E6a). Ambiente jsdom: os testes de
// componentes usam @testing-library/react; os de módulos puros (lib/format)
// rodariam em node, mas um único ambiente mantém o comando simples.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
