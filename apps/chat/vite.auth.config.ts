// Сборка страницы единого входа Redline ID (auth.html → dist-auth, путь /auth/). Чат собирается отдельно (vite.config.ts).
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  base: '/auth/',
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  plugins: [react()],
  publicDir: false,
  build: {
    target: 'es2022',
    sourcemap: false,
    outDir: 'dist-auth',
    emptyOutDir: true,
    rollupOptions: {
      input: { index: 'auth.html' },
      // странице входа не нужен Matrix: модули без побочных эффектов, кроме стилей и web-компонента линий
      treeshake: { moduleSideEffects: (id: string) => /\.css(\?|$)|red-lines|@fontsource/.test(id) },
    },
  },
});
