import {defineConfig} from '@playwright/test';
import path from 'node:path';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.e2e.ts',
  use: {
    baseURL: 'http://127.0.0.1:4175/',
    browserName: 'chromium',
    headless: true,
  },
  webServer: {
    command: 'pnpm exec vite --config frontend/host/e2e/vite.config.ts --host 127.0.0.1 --port 4175',
    url: 'http://127.0.0.1:4175/leave-guard.html',
    reuseExistingServer: false,
    cwd: path.resolve(__dirname, '../..'),
    // The Angular compiler removes its staging folders when the server closes; a SIGKILL would leave them in /tmp.
    gracefulShutdown: {signal: 'SIGTERM', timeout: 10_000},
  },
});
