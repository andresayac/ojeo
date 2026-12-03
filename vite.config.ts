import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/** The web app. The server serves dist/web; in development, Vite proxies API calls to it. */
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: false,
    assetsDir: 'assets',
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4000',
      '/frame': 'http://127.0.0.1:4000',
      '/static': 'http://127.0.0.1:4000',
      '/plugins': 'http://127.0.0.1:4000',
      '/mcp': 'http://127.0.0.1:4000',
    },
  },
});
