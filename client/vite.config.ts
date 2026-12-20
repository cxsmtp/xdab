import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: { target: 'es2022' },
  // In development the API runs separately (npm run dev:server).
  server: { proxy: { '/api': 'http://localhost:3000' } },
});
