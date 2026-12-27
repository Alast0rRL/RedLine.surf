import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

// Отдельная сборка сайта RedHead (redhead.html)
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'redhead-sw.ts',
      registerType: 'autoUpdate',
      injectRegister: false,
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        maximumFileSizeToCacheInBytes: 12 * 1024 * 1024,
      },
      manifest: false,
      devOptions: { enabled: false },
    }),
  ],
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
