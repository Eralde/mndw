import {defineConfig, devices} from '@playwright/test';
import path from 'node:path';
import {REPO_ROOT} from './stage.js';

const configDir = __dirname;

export default defineConfig({
  testDir: configDir,
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: {timeout: 12_000},
  reporter: [['list'], ['html', {outputFolder: path.join(REPO_ROOT, 'build/csp-e2e/playwright-report'),
    open: 'never'}]],
  outputDir: path.join(REPO_ROOT, 'build/csp-e2e/test-results'),
  use: {
    baseURL: 'http://127.0.0.1:4175/',
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    {name: 'chromium', use: {...devices['Desktop Chrome']}},
    {name: 'firefox', use: {...devices['Desktop Firefox']}},
    {name: 'webkit', use: {...devices['Desktop Safari']}},
  ],
  webServer: {
    command: 'node --import tsx build/csp-e2e/stage.ts',
    url: 'http://127.0.0.1:4175/',
    reuseExistingServer: false,
    timeout: 180_000,
    cwd: REPO_ROOT,
    // The staging script removes its run folder on SIGTERM; a SIGKILL would leave 37 MB behind each run.
    gracefulShutdown: {signal: 'SIGTERM', timeout: 10_000},
  },
});
