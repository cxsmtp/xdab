import { defineConfig } from 'vite';

// The moment of the build, in Gulf time (where the app is used): shown on every screen and saved with every session.
const stamp = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
  .format(new Date()).replace(',', '').replace(/ /g, '-');

export default defineConfig({
  define: { __XDAB_VERSION__: JSON.stringify(`v${stamp}`) },
  base: './',
  build: { target: 'es2022' },
  // In development the API runs separately (npm run dev:server).
  server: { proxy: { '/api': 'http://localhost:3000' } },
});
