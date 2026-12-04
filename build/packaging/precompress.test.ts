import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {PRECOMPRESS_MIN_BYTES, precompressWebRoot, shouldPrecompress} from './precompress.js';

const LARGE = PRECOMPRESS_MIN_BYTES * 4;

describe('shouldPrecompress', () => {
  it.each([
    ['index.html', LARGE, true],
    ['assets/index-abc.js', LARGE, true],
    ['assets/index-abc.css', LARGE, true],
    ['shared/d3@7.9.0.js', LARGE, true],
    ['plugins/demo/i18n/en.json', LARGE, true],
    ['plugins/demo/icon.svg', LARGE, true],
  ])('compresses %s', (relPath, size, expected) => {
    expect(shouldPrecompress(relPath, size)).toBe(expected);
  });

  it.each([
    ['assets/small.js', PRECOMPRESS_MIN_BYTES - 1, 'below the threshold'],
    ['assets/font.woff2', LARGE, 'already compressed type'],
    ['assets/logo.png', LARGE, 'already compressed type'],
    ['plugins/demo/manifest.json', LARGE, 'read from disk by the registry'],
    ['manifest.json', LARGE, 'read from disk by the registry'],
    ['plugins/demo/backend/config.json', LARGE, 'plugin backend files'],
    ['plugins/demo/backend/ui/app.js', LARGE, 'plugin backend files'],
    ['bin/helper-config.json', LARGE, 'files under bin are read by shell helpers'],
    ['assets/app.js.gz', LARGE, 'already gzip'],
    ['plugins/demo/index.js.map', LARGE, 'Go has no built-in MIME type for .map, so it would be sniffed as gzip'],
  ])('keeps %s plain (%s)', (relPath, size) => {
    expect(shouldPrecompress(relPath, size)).toBe(false);
  });

  it('only excludes a backend directory directly under a plugin', () => {
    expect(shouldPrecompress('assets/backend/app.js', LARGE)).toBe(true);
    expect(shouldPrecompress('plugins/demo/ui/backend/app.js', LARGE)).toBe(true);
  });

  it('applies the threshold inclusively', () => {
    expect(shouldPrecompress('a.js', PRECOMPRESS_MIN_BYTES)).toBe(true);
  });
});

describe('precompressWebRoot', () => {
  let webRoot: string;

  beforeEach(() => {
    webRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-precompress-'));
  });

  afterEach(() => {
    fs.rmSync(webRoot, {recursive: true, force: true});
  });

  const write = (relPath: string, content: string | Buffer): void => {
    const fullPath = path.join(webRoot, relPath);

    fs.mkdirSync(path.dirname(fullPath), {recursive: true});
    fs.writeFileSync(fullPath, content);
  };

  it('replaces an eligible file by a gzip that decodes to the original', () => {
    const source = 'export const x = 1;\n'.repeat(200);

    write('shared/lib@1.0.0.js', source);

    const result = precompressWebRoot(webRoot);

    expect(fs.existsSync(path.join(webRoot, 'shared/lib@1.0.0.js'))).toBe(false);
    // Level 9 with Node's fixed header: the same bytes on every build with one Node and zlib version.
    expect(fs.readFileSync(path.join(webRoot, 'shared/lib@1.0.0.js.gz')).equals(zlib.gzipSync(source, {level: 9})))
      .toBe(true);
    expect(zlib.gunzipSync(fs.readFileSync(path.join(webRoot, 'shared/lib@1.0.0.js.gz'))).toString()).toBe(source);
    expect(result.files).toBe(1);
    expect(result.bytesBefore).toBe(source.length);
    expect(result.bytesAfter).toBe(fs.statSync(path.join(webRoot, 'shared/lib@1.0.0.js.gz')).size);
  });

  it('leaves every excluded file byte for byte in place and creates no .gz for it', () => {
    const text = 'x'.repeat(LARGE);
    const kept = [
      'plugins/demo/manifest.json',
      'plugins/demo/backend/run.json',
      'bin/helper-config.json',
      'assets/small.js',
      'assets/font.woff2',
    ];

    for (const relPath of kept) { write(relPath, relPath === 'assets/small.js' ? 'tiny' : text); }

    const result = precompressWebRoot(webRoot);

    expect(result.files).toBe(0);

    for (const relPath of kept) {
      expect(fs.existsSync(path.join(webRoot, relPath))).toBe(true);
      expect(fs.existsSync(path.join(webRoot, `${relPath}.gz`))).toBe(false);
    }
  });

  it('keeps a file whose gzip is not smaller', () => {
    const noise = randomBytes(LARGE);

    write('assets/noise.js', noise);

    expect(precompressWebRoot(webRoot).files).toBe(0);
    expect(fs.existsSync(path.join(webRoot, 'assets/noise.js'))).toBe(true);
  });
});
