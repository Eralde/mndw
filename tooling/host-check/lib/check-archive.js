import {unzipSync, zipSync} from 'fflate';

const LINES_PATH = 'backend/lines.sh';
const LINES_DECLARATION = './lines.sh';
const ENTRY_PATH = 'backend/check-entry.sh';

// The command ends up inside a shell script, so only plain relative paths are accepted.
const SAFE_COMMAND = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[\w.\/-]+$/;

function entryOptions(path) {
  const perm = path.startsWith('backend/') ? 0o755 : 0o644;

  return {os: 3, attrs: (0o100000 + perm) * 0x10000};
}

// mndwd stores an upload without exec bits and adds them only to `backend.command` at approval. The wrapper makes
// both files executable, then replaces itself with the backend and passes the packaged line program path.
function entryScript(command) {
  return [
    '#!/bin/sh',
    'd="$MNDW_PLUGIN_DIR"',
    `chmod 755 "$d/${LINES_PATH}" "$d/${command}" || exit 1`,
    `exec "$d/${command}" --program "$d/${LINES_PATH}" "$@"`,
    '',
  ].join('\n');
}

// The `exec:` entry of a manifest copy with lines.sh added to it (the grammar has one entry, comma-separated
// names, `*` first). A manifest without one gets an entry of its own, placed last.
function withLinesDeclared(capabilities) {
  const list = Array.isArray(capabilities) ? capabilities : [];
  const index = list.findIndex((capability) => typeof capability === 'string' && capability.startsWith('exec:'));

  if (index === -1) {
    return [...list, `exec:${LINES_DECLARATION}`];
  }

  const names = list[index].slice('exec:'.length).split(',');

  if (names.includes(LINES_DECLARATION)) {
    return list;
  }

  return list.map((capability, position) => position === index ? `${capability},${LINES_DECLARATION}` : capability);
}

/**
 * Returns a new uploadable archive: the input plus `lines.sh`.
 *
 * A manifest with a hosted runtime (an embedded Lua script or a native guest) stays valid as it is: the command
 * stays, the `exec:` entry of the manifest copy gains `./lines.sh`, and `backend.args` gains
 * `--program backend/lines.sh`. Approval makes the declared file executable, and the host's `exec:` check runs
 * for lines.sh as it does for any program.
 *
 * Any other manifest gets `backend/check-entry.sh`, which becomes the manifest's `backend.command` and starts the
 * original command with lines.sh. The other manifest keys, `backend.args` included, stay as they are and reach
 * the binary through `"$@"`.
 */
export function addLinesToArchive(archive, lines) {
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

  const runtime = manifest.backend.runtime;

  if (
    runtime !== undefined
    && !['native-standalone', 'native-guest', 'embedded-lua'].includes(runtime)
  ) {
    throw new Error('backend.runtime must be "native-standalone", "native-guest", or "embedded-lua"');
  }

  const entries = {};

  for (const [path, contents] of Object.entries(files)) {
    entries[path] = [contents, entryOptions(path)];
  }

  entries[LINES_PATH] = [lines, entryOptions(LINES_PATH)];

  if (runtime === 'native-guest' || runtime === 'embedded-lua') {
    const backend = {...manifest.backend, args: [...(manifest.backend.args ?? []), '--program', LINES_PATH]};

    entries['manifest.json'] = [
      new TextEncoder().encode(
        JSON.stringify({...manifest, capabilities: withLinesDeclared(manifest.capabilities), backend}),
      ),
      entryOptions('manifest.json'),
    ];

    return zipSync(entries, {level: 9});
  }

  entries[ENTRY_PATH] = [new TextEncoder().encode(entryScript(command)), entryOptions(ENTRY_PATH)];
  entries['manifest.json'] = [
    new TextEncoder().encode(JSON.stringify({...manifest, backend: {...manifest.backend, command: ENTRY_PATH}})),
    entryOptions('manifest.json'),
  ];

  return zipSync(entries, {level: 9});
}
