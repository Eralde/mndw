import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {request} from 'node:http';

import {afterEach, describe, expect, it, vi} from 'vitest';
import {type Logger, createServer} from 'vite';
import {contentSecurityPolicyHeaders, inlineScriptHashes} from '@mndw/sdk-internal/content-security-policy';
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
  writeFileSync(join(pluginDir, 'assets/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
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

    const req = request(
      {hostname: url.hostname, port: url.port, path, headers, family: 4},
      (response) => {
        let body = '';

        response.setEncoding('utf8');
        response.on(
          'data',
          (chunk: string) => {
            body += chunk;
          },
        );
        response.on('end', () => resolve({status: response.statusCode ?? 0, body, headers: response.headers}));
      },
    );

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

async function requestPrebuiltScript(): Promise<{
  response: {status: number; body: string; headers: import('node:http').IncomingHttpHeaders};
  historyResponse: {status: number; body: string; headers: import('node:http').IncomingHttpHeaders};
  warmupPaths: string[];
}> {
  const {pluginDir, hostDir} = createFixture();

  writeFileSync(
    join(hostDir, 'index.html'),
    '<!doctype html><html><head><script>window.theme = true;</script><script type="importmap">{"imports":{}}</script>'
      + '<script type="module" crossorigin src="/assets/a.js"></script></head><body></body></html>',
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
    const historyResponse = await requestRaw(url, '/settings', {accept: 'text/html'});

    return {response, historyResponse, warmupPaths: warmupRequest.mock.calls.map(([path]) => path)};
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
  vi.unstubAllEnvs();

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
      // The host asks for the icon with the revision in the query, at the plugin's own path.
      expect(await requestRaw(url, '/assets/icon.svg?v=0.1.0')).toMatchObject({
        status: 200,
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    } finally {
      await server.close();
    }
  });

  it('serves the host icons from the host root, with the plugin root winning a clash', async () => {
    const {pluginDir, hostDir} = createFixture();

    writeFileSync(join(hostDir, 'favicon.svg'), 'host icon');
    writeFileSync(join(hostDir, 'apple-touch-icon.png'), 'host touch icon');
    writeFileSync(join(pluginDir, 'apple-touch-icon.png'), 'plugin touch icon');

    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      plugins: [prebuiltHost(hostDir)],
      server: {host: '127.0.0.1', port: 32900},
    });

    try {
      await server.listen();

      const url = new URL(server.resolvedUrls?.local[0] ?? '');
      const icon = await requestRaw(url, '/favicon.svg', {accept: 'image/avif,image/webp,*/*'});

      expect(icon).toMatchObject({status: 200, body: 'host icon'});
      expect(icon.headers['content-type']).toBe('image/svg+xml');
      expect(await requestRaw(url, '/apple-touch-icon.png')).toMatchObject({body: 'plugin touch icon'});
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
});

describe('prebuiltHost shared module warmup', () => {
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

  it('returns 404 for a missing shared bundle', async () => {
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
});

describe('plugin source shared paths', () => {
  it('keeps plugin-owned shared source files available', async () => {
    const {pluginDir, hostDir} = createFixture();

    mkdirSync(join(pluginDir, 'shared'));
    mkdirSync(join(pluginDir, 'src', 'shared'), {recursive: true});
    writeFileSync(join(pluginDir, 'shared', 'x.js'), 'export const x = "absolute";');
    writeFileSync(join(pluginDir, 'src', 'shared', 'relative.js'), 'export const x = "relative";');
    writeFileSync(
      join(pluginDir, 'src', 'index.ts'),
      'import {x as absolute} from "/shared/x.js";\n'
        + 'import {x as relative} from "./shared/relative.js";\n'
        + 'export {absolute, relative};',
    );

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
      const source = await requestRaw(url, '/src/index.ts');
      const absoluteImport = await requestRaw(url, '/shared/x.js');
      const relativeImport = await requestRaw(url, '/src/shared/relative.js');

      expect(source.status).toBe(200);
      expect(source.body).toContain('"/shared/x.js"');
      expect(source.body).toContain('"/src/shared/relative.js"');
      expect(absoluteImport.status).toBe(200);
      expect(absoluteImport.body).toContain('export const x = "absolute";');
      expect(relativeImport.status).toBe(200);
      expect(relativeImport.body).toContain('export const x = "relative";');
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

  it('sends an enforced CSP with hashes and no extra loopback script sources', async () => {
    vi.stubEnv('MNDW_CSP', 'off');

    const {response, historyResponse} = await requestPrebuiltScript();
    const policy = contentSecurityPolicyHeaders({html: response.body, scriptSources: []});
    const historyPolicy = contentSecurityPolicyHeaders({html: historyResponse.body, scriptSources: []});
    const inlineHashes = inlineScriptHashes(response.body);

    expect(inlineHashes).toHaveLength(2);
    expect(historyResponse.status).toBe(200);
    expect(response.headers['content-security-policy']).toBe(policy.enforced);
    expect(response.headers['content-security-policy-report-only']).toBe(policy.reportOnly);
    expect(response.headers['content-security-policy']).not.toContain('http://localhost:');
    expect(response.headers['content-security-policy']).not.toContain('http://127.0.0.1:');
    expect(response.headers['content-security-policy']).toContain(inlineHashes[0]);
    expect(historyResponse.headers['content-security-policy']).toBe(historyPolicy.enforced);
    expect(historyResponse.headers['content-security-policy-report-only']).toBe(historyPolicy.reportOnly);
    expect(historyResponse.headers['content-security-policy']).not.toContain('http://localhost:');
    expect(historyResponse.headers['content-security-policy']).not.toContain('http://127.0.0.1:');
    expect(inlineScriptHashes(historyResponse.body)).toHaveLength(2);
  });
});
