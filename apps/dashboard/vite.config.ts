import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `pnpm dev`: the SPA on 127.0.0.1:5173 with /api proxied to the control plane (same origin, so the
// SameSite=Strict session cookie works exactly as behind nginx in the image).
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/api': { target: process.env.AETHER_API_URL ?? 'http://127.0.0.1:3000', changeOrigin: false } },
  },
  build: { outDir: 'dist', sourcemap: true },
});
