import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = process.env.QH_API_URL ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': target,
      '/artifacts': target,
      '/demo': target,
      '/healthz': target,
      '/ws': { target: target.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
});
