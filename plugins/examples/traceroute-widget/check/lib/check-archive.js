import {unzipSync, zipSync} from 'fflate';

const FAKE_PATH = 'backend/fake-traceroute.sh';
const FAKE_DECLARATION = './fake-traceroute.sh';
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

// The `exec:` entry of a manifest copy with the fake added to it (the grammar has one entry, comma-separated
// names, `*` first). A manifest without one gets an entry of its own, placed last.
function withFakeDeclared(capabilities) {
  const list = Array.isArray(capabilities) ? capabilities : [];
  const index = list.findIndex((capability) => typeof capability === 'string' && capability.startsWith('exec:'));

  if (index === -1) {
    return [...list, `exec:${FAKE_DECLARATION}`];
  }

  const names = list[index].slice('exec:'.length).split(',');

  if (names.includes(FAKE_DECLARATION)) {
    return list;
  }

  return list.map((capability, position) => position === index ? `${capability},${FAKE_DECLARATION}` : capability);
}

/**
 * Returns a new uploadable archive: the input plus the fake traceroute.
 *
 * A manifest with a hosted runtime (an embedded Lua script or a native guest) is declared valid as it is: the command stays, the
 * `exec:` entry of the manifest copy gains `./fake-traceroute.sh` and `backend.args` gains `--traceroute
 * backend/fake-traceroute.sh`. Approval makes the declared file executable, and the host's `exec:` check runs for
 * the fake as it does for any program.
 *
 * Any other manifest gets `backend/check-entry.sh`, which becomes the manifest's `backend.command` and starts the
 * original command with the fake. The other manifest keys, `backend.args` included, stay as they are and reach
 * the binary through `"$@"`.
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

  entries[FAKE_PATH] = [fake, entryOptions(FAKE_PATH)];

  if (runtime === 'native-guest' || runtime === 'embedded-lua') {
    const backend = {...manifest.backend, args: [...(manifest.backend.args ?? []), '--traceroute', FAKE_PATH]};

    entries['manifest.json'] = [
      new TextEncoder().encode(
        JSON.stringify({...manifest, capabilities: withFakeDeclared(manifest.capabilities), backend}),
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
