import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** Files smaller than this stay plain: gzip saves little there and a header is not free. */
export const PRECOMPRESS_MIN_BYTES = 1024;

/**
 * Text and wasm assets the browser fetches; images and fonts are already compressed. No `.map`: Go has no
 * built-in MIME type for it, so mndwd would sniff the gzip bytes and answer `application/x-gzip`.
 */
const PRECOMPRESS_EXTENSIONS: ReadonlySet<string> = new Set([
  '.css',
  '.html',
  '.js',
  '.json',
  '.mjs',
  '.svg',
  '.wasm',
]);

export interface PrecompressResult {
  /** Files replaced by a `.gz` sibling. */
  readonly files: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

/**
 * Whether a staged web-root file (POSIX path relative to the web root) ships as gzip only.
 *
 * Excluded because something other than a browser reads them from disk: `plugins/<name>/backend/**`
 * (executed or read by plugin backends), `bin/**` (shell helpers) and every `manifest.json` (mndwd's registry
 * reads built-in manifests from the plugin directory).
 */
export function shouldPrecompress(relPosixPath: string, size: number): boolean {
  const segments = relPosixPath.split('/');
  const baseName = segments[segments.length - 1] ?? '';

  if (size < PRECOMPRESS_MIN_BYTES || baseName === 'manifest.json') { return false; }

  if (segments[0] === 'bin' || (segments[0] === 'plugins' && segments[2] === 'backend')) { return false; }

  return PRECOMPRESS_EXTENSIONS.has(path.posix.extname(baseName).toLowerCase());
}

function walkFiles(root: string, rel = ''): string[] {
  const found: string[] = [];

  for (const dirent of fs.readdirSync(path.join(root, rel), {withFileTypes: true})) {
    const childRel = rel === '' ? dirent.name : `${rel}/${dirent.name}`;

    if (dirent.isDirectory()) {
      found.push(...walkFiles(root, childRel));
    } else if (dirent.isFile()) {
      found.push(childRel);
    }
  }

  return found;
}

/**
 * Replaces each eligible file under `webRoot` with `<file>.gz` (gzip level 9 with Node's fixed header; the bytes are reproducible for one Node and zlib version).
 * mndwd serves the `.gz` with `Content-Encoding: gzip` and decompresses it for the rare client without gzip.
 * A file whose gzip is not smaller stays as it is.
 */
export function precompressWebRoot(webRoot: string): PrecompressResult {
  let files = 0;
  let bytesBefore = 0;
  let bytesAfter = 0;

  for (const relPosixPath of walkFiles(webRoot)) {
    const fullPath = path.join(webRoot, relPosixPath);
    const size = fs.statSync(fullPath).size;

    if (!shouldPrecompress(relPosixPath, size)) { continue; }

    const compressed = zlib.gzipSync(fs.readFileSync(fullPath), {level: zlib.constants.Z_BEST_COMPRESSION});

    if (compressed.length >= size) { continue; }

    fs.writeFileSync(`${fullPath}.gz`, compressed);
    fs.rmSync(fullPath);

    files += 1;
    bytesBefore += size;
    bytesAfter += compressed.length;
  }

  return {files, bytesBefore, bytesAfter};
}
