import {svelte} from '@sveltejs/vite-plugin-svelte';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    svelte(),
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
  build: {
    rollupOptions: {
      input: [
        fileURLToPath(new URL('./leave-guard.html', import.meta.url)),
        fileURLToPath(new URL('./tile-header.html', import.meta.url)),
      ],
    },
  },
});
