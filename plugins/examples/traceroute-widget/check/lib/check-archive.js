import {unzipSync, zipSync} from 'fflate';

const FAKE_PATH = 'backend/fake-traceroute.sh';
const ENTRY_PATH = 'backend/check-entry.sh';

// The command ends up inside a shell script, so only plain relative paths are accepted.
const SAFE_COMMAND = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[\w.\/-]+$/;

function entryOptions(path) {
  const perm = path.startsWith('backend/') ? 0o755 : 0o644;

  return {os: 3, attrs: (0o100000 + perm) * 0x10000};
}

// mndwd stores an upload without exec bits and adds them only to `backend.command` at approval. So the fake cannot
// be run by mode: the wrapper becomes the command, makes both files executable and starts the real binary with
// `--traceroute`. `exec` keeps the pid, so TERM from mndwd reaches the binary.
function entryScript(command) {
  return [
    '#!/bin/sh',
    'd="$MNDW_PLUGIN_DIR"',
    `chmod 755 "$d/${FAKE_PATH}" "$d/${command}" || exit 1`,
    `exec "$d/${command}" --traceroute "$d/${FAKE_PATH}" "$@"`,
    '',
  ].join('\n');
}

/**
 * Returns a new uploadable archive: the input plus the fake traceroute and `backend/check-entry.sh`, which
 * becomes the manifest's `backend.command` and starts the original command with the fake. The other manifest
 * keys, `backend.args` included, stay as they are and reach the binary through `"$@"`.
 */
export function addFakeToArchive(archive, fake) {
  const files = unzipSync(archive);
  const manifestBytes = files['manifest.json'];

  if (manifestBytes === undefined) {
    throw new Error('the archive has no manifest.json');
  }

  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes));

  if (manifest?.backend?.kind !== 'service') {
    throw new Error('the archive manifest has no service backend');
  }

  const command = manifest.backend.command;

  if (typeof command !== 'string' || !SAFE_COMMAND.test(command)) {
    throw new Error('the archive manifest has no usable backend.command (a plain relative path is needed)');
  }

  const entries = {};

  for (const [path, contents] of Object.entries(files)) {
    entries[path] = [contents, entryOptions(path)];
  }

  entries[FAKE_PATH] = [fake, entryOptions(FAKE_PATH)];
  entries[ENTRY_PATH] = [new TextEncoder().encode(entryScript(command)), entryOptions(ENTRY_PATH)];
  entries['manifest.json'] = [
    new TextEncoder().encode(JSON.stringify({...manifest, backend: {...manifest.backend, command: ENTRY_PATH}})),
    entryOptions('manifest.json'),
  ];

  return zipSync(entries, {level: 9});
}
