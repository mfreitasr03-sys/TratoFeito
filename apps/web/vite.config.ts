import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Em dev, /api e /uploads são encaminhados para a API (sem CORS e sem URL fixa no frontend).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:4000', changeOrigin: true },
      '/uploads': { target: 'http://localhost:4000', changeOrigin: true },
    },
  },
});
