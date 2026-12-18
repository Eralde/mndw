import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';

import {unzipSync, zipSync} from 'fflate';

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

// mndwd stores an upload without exec bits and sets them on `backend.command` at approval, so these modes are only
// what `unzip` shows.
function entryOptions(entryPath) {
  const perm = entryPath.startsWith('backend/') ? 0o755 : 0o644;

  return {os: 3, attrs: (0o100000 + perm) * 0x10000};
}

/** Every regular file under `dir`, keyed by its `/`-separated path relative to `dir`, as an archive's entries. */
export function readPluginDirectory(dir) {
  const files = {};

  for (const entry of readdirSync(dir, {recursive: true, withFileTypes: true})) {
    if (entry.isFile()) {
      const full = path.join(entry.parentPath, entry.name);

      files[path.relative(dir, full).split(path.sep).join('/')] = readFileSync(full);
    }
  }

  return files;
}

export function readArchive(archive) {
  return unzipSync(archive);
}

/**
 * `count` archives of one plugin, the i-th (from 1) named `<name>-<i>` in its `manifest.json` and identical
 * otherwise, so mndwd installs them as `count` separate plugins. Returns `[{name, archive}]`.
 */
export function packCopies(files, count) {
  const manifestBytes = files['manifest.json'];

  if (manifestBytes === undefined) {
    throw new Error('the plugin has no manifest.json');
  }

  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));

  if (typeof manifest?.name !== 'string' || !NAME_PATTERN.test(manifest.name)) {
    throw new Error('the manifest has no valid name');
  }

  if (!Number.isInteger(count) || count < 1) {
    throw new Error('the count must be a whole number of 1 or more');
  }

  const copies = [];

  for (let index = 1; index <= count; index += 1) {
    const name = `${manifest.name}-${index}`;
    const entries = {};

    for (const [entryPath, contents] of Object.entries(files)) {
      const bytes = entryPath === 'manifest.json'
        ? new TextEncoder().encode(`${JSON.stringify({...manifest, name}, null, 2)}\n`)
        : contents;

      entries[entryPath] = [bytes, entryOptions(entryPath)];
    }

    copies.push({name, archive: zipSync(entries, {level: 9})});
  }

  return copies;
}
