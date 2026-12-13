import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { cspMetaTag } from './src/lib/csp';

// C1 (nº 38): CSP da SPA só no HTML do build — em dev, o Vite injeta script
// inline e usa WebSocket de HMR, que a política bloquearia.
const cspPlugin = (): Plugin => ({
  name: 'tf-csp',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<head>', `<head>\n    ${cspMetaTag()}`),
});

// Em dev, /api e /uploads são encaminhados para a API (sem CORS e sem URL fixa no frontend).
export default defineConfig({
  plugins: [react(), cspPlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:4000', changeOrigin: true },
      '/uploads': { target: 'http://localhost:4000', changeOrigin: true },
    },
  },
});
