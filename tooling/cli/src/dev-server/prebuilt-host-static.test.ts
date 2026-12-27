import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {request} from 'node:http';

import {afterEach, describe, expect, it, vi} from 'vitest';
import {type Logger, createServer} from 'vite';
import {pluginDependencies, sharedImportMap} from '@mndw/sdk-internal/shared-dependencies';

import {prebuiltHost} from './prebuilt-host.js';
import {sharedExternals} from './shared-externals.js';

const temporaryDirectories: string[] = [];
let nextSharedAssetPort = 38000;

function createFixture(): {pluginDir: string; hostDir: string} {
  const root = mkdtempSync(join(tmpdir(), 'mndw-prebuilt-host-'));

  temporaryDirectories.push(root);

  const pluginDir = join(root, 'plugin');
  const hostDir = join(root, 'host');

  mkdirSync(join(pluginDir, 'assets'), {recursive: true});
  mkdirSync(join(hostDir, 'assets'), {recursive: true});
  mkdirSync(join(hostDir, 'shared'), {recursive: true});
  writeFileSync(join(pluginDir, 'assets/plugin-only.png'), 'plugin asset');
  writeFileSync(join(hostDir, 'assets/a.js'), 'host asset');
  writeFileSync(join(hostDir, 'shared/mndw-ui@0.1.1.js'), 'shared asset');
  writeFileSync(join(hostDir, 'index.html'), '<html><body>prebuilt host</body></html>');

  return {pluginDir, hostDir};
}

async function requestRaw(
  url: URL,
  path: string,
  options: {accept?: string} = {},
): Promise<{status: number; body: string; headers: import('node:http').IncomingHttpHeaders}> {
  return await new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};

    if (options.accept !== undefined) {
      headers.accept = options.accept;
    }

    const req = request({hostname: url.hostname, port: url.port, path, headers, family: 4}, (response) => {
      let body = '';

      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.on('end', () => resolve({status: response.statusCode ?? 0, body, headers: response.headers}));
    });

    req.on('error', reject);
    req.end();
  });
}

async function requestSharedAsset(
  hostname: 'localhost' | '127.0.0.1',
): Promise<{status: number; body: string; headers: import('node:http').IncomingHttpHeaders}> {
  const {pluginDir, hostDir} = createFixture();
  const server = await createServer({
    root: pluginDir,
    configFile: false,
    appType: 'custom',
    plugins: [prebuiltHost(hostDir)],
    server: {host: '127.0.0.1', port: nextSharedAssetPort++},
  });

  try {
    await server.listen();

    const url = new URL(server.resolvedUrls?.local[0] ?? '');
    const pageAddress = new URL(`${url.protocol}//${hostname}:${url.port}`);

    return await requestRaw(pageAddress, '/shared/mndw-ui@0.1.1.js');
  } finally {
    await server.close();
  }
}

async function requestPrebuiltScript(): Promise<{response: {status: number; body: string}; warmupPaths: string[]}> {
  const {pluginDir, hostDir} = createFixture();

  writeFileSync(
    join(hostDir, 'index.html'),
    '<!doctype html><html><head><script type="module" crossorigin src="/assets/a.js"></script></head><body></body></html>',
  );

  const server = await createServer({
    root: pluginDir,
    configFile: false,
    appType: 'custom',
    plugins: [prebuiltHost(hostDir)],
    server: {host: '127.0.0.1', port: 35001},
  });

  try {
    await server.listen();

    const url = new URL(server.resolvedUrls?.local[0] ?? '');
    const warmupRequest = vi.spyOn(server, 'warmupRequest');
    const response = await requestRaw(url, '/');

    return {response, warmupPaths: warmupRequest.mock.calls.map(([path]) => path)};
  } finally {
    await server.close();
  }
}

function createRecordingLogger(): {errors: string[]; logger: Logger} {
  const errors: string[] = [];

  return {
    errors,
    logger: {
      info: () => {},
      warn: () => {},
      warnOnce: () => {},
      error: (message) => {
        errors.push(message);
      },
      clearScreen: () => {},
      hasErrorLogged: () => false,
      hasWarned: false,
    },
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('prebuiltHost', () => {
  it('serves host assets and falls through to plugin-root assets', async () => {
    const {pluginDir, hostDir} = createFixture();
    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      plugins: [prebuiltHost(hostDir)],
      server: {host: '127.0.0.1', port: 32001},
    });

    try {
      await server.listen();

      const url = new URL(server.resolvedUrls?.local[0] ?? '');
      const hostAsset = await requestRaw(url, '/assets/a.js');
      const pluginAsset = await requestRaw(url, '/assets/plugin-only.png');

      expect(hostAsset).toMatchObject({status: 200, body: 'host asset'});
      expect(pluginAsset).toMatchObject({status: 200, body: 'plugin asset'});
    } finally {
      await server.close();
    }
  });

  it.each(['/../package.json', '/%2e%2e/package.json', '/assets/../../x'])(
    'rejects traversal path %s',
    async (path) => {
      const {pluginDir, hostDir} = createFixture();
      const server = await createServer({
        root: pluginDir,
        configFile: false,
        appType: 'custom',
        plugins: [prebuiltHost(hostDir)],
        server: {host: '127.0.0.1', port: 32002 + Math.floor(Math.random() * 2000)},
      });

      try {
        await server.listen();

        const url = new URL(server.resolvedUrls?.local[0] ?? '');

        expect(await requestRaw(url, path)).toMatchObject({status: 404});
      } finally {
        await server.close();
      }
    },
  );

  it('serves history navigation through transformIndexHtml', async () => {
    const {pluginDir, hostDir} = createFixture();
    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      plugins: [prebuiltHost(hostDir)],
      server: {host: '127.0.0.1', port: 34001},
    });

    try {
      await server.listen();

      const url = new URL(server.resolvedUrls?.local[0] ?? '');
      const response = await requestRaw(url, '/settings/foo', {accept: 'text/html'});

      expect(response.status).toBe(200);
      expect(response.body).toContain('prebuilt host');
      expect(response.body).toContain('/@vite/client');
    } finally {
      await server.close();
    }
  });
});

describe('prebuiltHost shared assets', () => {
  it.each(['localhost', '127.0.0.1'] as const)(
    'serves the shared module from the page origin %s without CORS headers',
    async (hostname) => {
      const response = await requestSharedAsset(hostname);

      expect(response.status).toBe(200);
      expect(response.body).toBe('shared asset');
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
      expect(response.headers.vary).toBeUndefined();
    },
  );

  it('pre-transforms shared imports without logging missing-file errors', async () => {
    const {pluginDir, hostDir} = createFixture();
    const sharedUrl = sharedImportMap()['@mndw/ui'];

    if (sharedUrl === undefined) {
      throw new Error('shared import map has no @mndw/ui entry');
    }

    const sharedPath = join(hostDir, sharedUrl.slice(1));

    mkdirSync(dirname(sharedPath), {recursive: true});
    writeFileSync(sharedPath, 'export const sharedValue = "ready";');
    mkdirSync(join(pluginDir, 'src'));
    writeFileSync(join(pluginDir, 'src', 'index.ts'), 'import "@mndw/ui";');

    const {errors: loggedErrors, logger} = createRecordingLogger();
    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      customLogger: logger,
      optimizeDeps: {exclude: pluginDependencies('vanilla')},
      plugins: [sharedExternals('vanilla'), prebuiltHost(hostDir)],
      server: {host: '127.0.0.1', port: nextSharedAssetPort++},
    });

    try {
      await server.listen();

      const url = new URL(server.resolvedUrls?.local[0] ?? '');
      const source = await requestRaw(url, '/src/index.ts');

      await server.environments.client.warmupRequest(sharedUrl);

      expect(source.status).toBe(200);
      expect(source.body).toContain(sharedUrl);
      expect(loggedErrors).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('answers 404 for a shared library that the host lacks, whatever the plugin folder holds', async () => {
    const {pluginDir, hostDir} = createFixture();
    const sharedUrl = sharedImportMap().vue;
    const fallbackPath = join(pluginDir, sharedUrl.slice(1));

    mkdirSync(dirname(fallbackPath), {recursive: true});
    writeFileSync(fallbackPath, 'export {};');

    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      plugins: [prebuiltHost(hostDir)],
      server: {host: '127.0.0.1', port: nextSharedAssetPort++},
    });

    try {
      await server.listen();

      const url = new URL(server.resolvedUrls?.local[0] ?? '');
      const response = await requestRaw(url, sharedUrl);

      expect(response.status).toBe(404);
      expect(response.body).not.toBe('export {};');
    } finally {
      await server.close();
    }
  });

  it('keeps plugin-owned files under shared folders available', async () => {
    const {pluginDir, hostDir} = createFixture();

    mkdirSync(join(pluginDir, 'shared'));
    writeFileSync(join(pluginDir, 'shared', 'x.js'), 'export const x = "absolute";');

    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      plugins: [prebuiltHost(hostDir)],
      server: {host: '127.0.0.1', port: nextSharedAssetPort++},
    });

    try {
      await server.listen();

      const url = new URL(server.resolvedUrls?.local[0] ?? '');
      const response = await requestRaw(url, '/shared/x.js');

      expect(response.status).toBe(200);
      expect(response.body).toContain('export const x = "absolute";');
    } finally {
      await server.close();
    }
  });
});

describe('prebuiltHost production assets', () => {
  it('does not pre-transform production scripts from the prebuilt host', async () => {
    const {response, warmupPaths} = await requestPrebuiltScript();

    expect(response.status).toBe(200);
    expect(response.body).toContain('src="/assets/a.js"');
    expect(response.body).not.toContain('vite-ignore');
    expect(warmupPaths).not.toContain('/assets/a.js');
  });
});
