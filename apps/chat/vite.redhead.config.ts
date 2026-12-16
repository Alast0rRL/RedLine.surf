import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

// Отдельная сборка сайта RedHead (redhead.html): без PWA и service worker
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [react()],
  optimizeDeps: {
    // wasm грузится через new URL(..., import.meta.url) — пре-бандлинг его ломает
    exclude: ['@matrix-org/matrix-sdk-crypto-wasm', 'ogg-opus-decoder'],
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist-redhead',
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL('./redhead.html', import.meta.url)),
    },
  },
  server: {
    port: 5174,
    proxy: { '/tgws': { target: 'https://chat.redline.surf', changeOrigin: true, ws: true } },
  },
});
