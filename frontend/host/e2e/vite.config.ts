import {svelte} from '@sveltejs/vite-plugin-svelte';
import vue from '@vitejs/plugin-vue';
import {angularSandboxPlugin} from '@mndw/angular-compiler/vite';
import {fileURLToPath} from 'node:url';
import {sandboxPlugin} from '../scripts/sandbox-plugin.js';
import {defineConfig} from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    svelte(),
    vue(),
    sandboxPlugin(null),
    angularSandboxPlugin(fileURLToPath(new URL('../../../plugins/builtin/tx-rx-chart-widget', import.meta.url))),
    angularSandboxPlugin(fileURLToPath(new URL('../../../plugins/builtin/mws-page', import.meta.url))),
    {
      name: 'leave-guard-fixture-history-fallback',
      configureServer(server) {
        server.middlewares.use((request, _response, next) => {
          const pathname = request.url?.split('?')[0];

          if (pathname === '/a' || pathname === '/b' || pathname === '/c') {
            request.url = `/leave-guard.html${request.url?.slice(pathname.length) ?? ''}`;
          }

          next();
        });
      },
    },
  ],
  server: {
    host: '127.0.0.1',
    port: 4175,
    strictPort: true,
  },
  resolve: {
    conditions: ['browser'],
  },
  optimizeDeps: {
    // Vite scans only the pages of `build.rollupOptions.input` by default. Packages of the other pages would then be
    // found when a test opens one, and the late optimizing reloads every open page, also the pages of other workers.
    entries: ['*.html'],
  },
  build: {
    rollupOptions: {
      input: [
        fileURLToPath(new URL('./leave-guard.html', import.meta.url)),
        fileURLToPath(new URL('./tile-header.html', import.meta.url)),
        fileURLToPath(new URL('./page-frame.html', import.meta.url)),
        fileURLToPath(new URL('./builtin-tile.html', import.meta.url)),
        fileURLToPath(new URL('./dashboard-persistence.html', import.meta.url)),
      ],
    },
  },
});
