import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {stageWebRoot} from './stage.js';

void test('stageWebRoot copies the host and builtins, then precompresses browser assets', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mndw-csp-stage-'));
  const hostDist = path.join(root, 'host-dist');
  const builtinDist = path.join(root, 'builtin-dist');
  const destination = path.join(root, 'webroot');
  const html = `<main>${'host application '.repeat(160)}</main>`;
  const javascript = `export const plugin = '${'builtin widget '.repeat(180)}';`;

  try {
    mkdirSync(hostDist, {recursive: true});
    mkdirSync(path.join(builtinDist, 'clock-widget'), {recursive: true});
    writeFileSync(path.join(hostDist, 'index.html'), html);
    writeFileSync(path.join(builtinDist, 'clock-widget', 'manifest.json'), '{"name":"clock-widget"}');
    writeFileSync(path.join(builtinDist, 'clock-widget', 'index.js'), javascript);

    const result = stageWebRoot(hostDist, builtinDist, destination);

    assert.equal(result.root, destination);
    assert.ok(result.files >= 2);
    assert.equal(readFileSync(path.join(destination, 'index.html.gz')).byteLength > 0, true);
    assert.equal(readFileSync(path.join(destination, 'index.html.gz')).byteLength < html.length, true);
    assert.equal(gunzipSync(readFileSync(path.join(destination, 'index.html.gz'))).toString('utf8'), html);
    assert.equal(
      gunzipSync(readFileSync(path.join(destination, 'plugins', 'clock-widget', 'index.js.gz'))).toString('utf8'),
      javascript,
    );
    assert.equal(
      readFileSync(path.join(destination, 'plugins', 'clock-widget', 'manifest.json'), 'utf8'),
      '{"name":"clock-widget"}',
    );
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
