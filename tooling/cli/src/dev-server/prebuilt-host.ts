import {createReadStream, readFileSync, statSync} from 'node:fs';
import {extname, relative, resolve, sep} from 'node:path';
import {contentSecurityPolicyHeaders} from '@mndw/sdk-internal/content-security-policy';
import {sharedImportMap} from '@mndw/sdk-internal/shared-dependencies';

import type {Plugin} from 'vite';

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};
const SHARED_URLS = new Set(Object.values(sharedImportMap()));

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);

  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..');
}

function existingFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function sendStaticFile(path: string, response: import('node:http').ServerResponse): void {
  response.statusCode = 200;

  response.setHeader('Content-Type', CONTENT_TYPES[extname(path)] ?? 'application/octet-stream');
  createReadStream(path).pipe(response);
}

/**
 * The page's icons sit next to index.html in the host build. Vite looks for them in the plugin root, finds nothing
 * and the tab gets no icon. A file of the plugin at the same path still wins.
 */
function sendHostRootFile(
  pathname: string,
  hostPath: string,
  pluginPath: string,
  response: import('node:http').ServerResponse,
): boolean {
  const isRootFile = pathname !== '/index.html' && !pathname.slice(1).includes('/');

  if (!isRootFile || !existingFile(hostPath) || existingFile(pluginPath)) {
    return false;
  }

  sendStaticFile(hostPath, response);

  return true;
}

function sendNotFound(response: import('node:http').ServerResponse): void {
  response.statusCode = 404;

  response.end();
}

function loadSharedBundle(hostRoot: string, id: string): string | undefined {
  if (!SHARED_URLS.has(id)) {
    return undefined;
  }

  const sharedPath = resolve(hostRoot, `.${id}`);

  if (!isWithin(hostRoot, sharedPath) || !existingFile(sharedPath)) {
    return undefined;
  }

  return readFileSync(sharedPath, 'utf8');
}

function serveHostRequest(
  request: import('node:http').IncomingMessage,
  response: import('node:http').ServerResponse,
  next: () => void,
  server: import('vite').ViteDevServer,
  hostRoot: string,
  pluginRoot: string,
): void {
  if (request.method !== 'GET' || request.url === undefined) {
    next();

    return;
  }

  const rawPath = request.url.split('?', 1)[0] ?? '/';
  let pathname: string;

  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    sendNotFound(response);

    return;
  }

  const hostPath = resolve(hostRoot, `.${pathname}`);

  if (!isWithin(hostRoot, hostPath)) {
    sendNotFound(response);

    return;
  }

  if (pathname === '/') {
    void sendIndex(request.url, response, server, hostRoot);

    return;
  }

  if (pathname.startsWith('/assets/') || pathname.startsWith('/shared/')) {
    if (existingFile(hostPath)) {
      sendStaticFile(hostPath, response);

      return;
    }

    if (SHARED_URLS.has(pathname)) {
      sendNotFound(response);

      return;
    }

    next();

    return;
  }

  const pluginPath = resolve(pluginRoot, `.${pathname}`);

  if (existingFile(hostPath) || existingFile(pluginPath)) {
    if (!sendHostRootFile(pathname, hostPath, pluginPath, response)) {
      next();
    }

    return;
  }

  if ((request.headers.accept ?? '').includes('text/html')) {
    void sendIndex(request.url, response, server, hostRoot);

    return;
  }

  next();
}

/** Serves prebuilt host assets and history routes ahead of Vite's plugin-root middleware. */
export function prebuiltHost(dir: string): Plugin {
  const hostRoot = resolve(dir);

  return {
    name: 'mndw-dev-prebuilt-host',
    load(id) {
      return loadSharedBundle(hostRoot, id);
    },
    configureServer(server) {
      const pluginRoot = resolve(server.config.root);

      server.middlewares.use((request, response, next) => {
        serveHostRequest(request, response, next, server, hostRoot, pluginRoot);
      });
    },
  };
}

async function sendIndex(
  url: string,
  response: import('node:http').ServerResponse,
  server: import('vite').ViteDevServer,
  hostRoot: string,
): Promise<void> {
  const indexPath = resolve(hostRoot, 'index.html');

  if (!isWithin(hostRoot, indexPath) || !existingFile(indexPath)) {
    response.statusCode = 404;

    response.end();

    return;
  }

  try {
    const sourceHtml = readFileSync(indexPath, 'utf8');
    const htmlWithIgnoredAssets = sourceHtml.replace(
      /<script\b(?=[^>]*\btype\s*=\s*["']module["'])(?=[^>]*\bsrc\s*=\s*["']\/assets\/)(?![^>]*\bvite-ignore\b)[^>]*>/gi,
      (script) => script.replace(/^<script\b/i, '<script vite-ignore'),
    );
    const html = await server.transformIndexHtml(url, htmlWithIgnoredAssets);
    const policy = contentSecurityPolicyHeaders({html, scriptSources: []});

    response.statusCode = 200;

    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.setHeader('Content-Security-Policy', policy.enforced);
    response.setHeader('Content-Security-Policy-Report-Only', policy.reportOnly);
    response.end(html);
  } catch {
    response.statusCode = 500;

    response.end('Failed to transform prebuilt host index.html');
  }
}
