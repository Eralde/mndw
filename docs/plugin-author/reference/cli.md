# CLI commands

Install `@mndw/cli` in your plugins project as described in [project setup](/guides/project-setup). Run commands with
`npx mndw` from that project, passing the plugin folder as `<plugin-dir>`.

| Command | Purpose | Guide |
| --- | --- | --- |
| `create` | `npx mndw create <name>` scaffolds a widget or page; `--backend` accepts `sh`, `go`, `cpp`, `c`, `lua` or `nim`. | [Project setup](/guides/project-setup) |
| `dev` | `npx mndw dev <plugin-dir>` runs a plugin with the development host. Restart it after you change `history` in the manifest. | [Local development](/guides/local-development) |
| `test-backend` | `npx mndw test-backend <plugin-dir> --scenario <file> [-- <command>...]` runs a hosted backend under the test host. | [`mndw test-backend`](#mndw-test-backend) |
| `validate` | `npx mndw validate <plugin-dir>` checks its manifest, entry, locale catalogs, and styles built from source (Angular component styles are not checked). | [Validation and packaging](/guides/validation-and-packaging) |
| `pack` | `npx mndw pack <plugin-dir>` builds the frontend and stages runtime files in `dist/`. | [Validation and packaging](/guides/validation-and-packaging) |
| `zip` | `npx mndw zip <plugin-dir> [--target <target>]` creates an upload archive; a Go backend needs `--target mipsel\|mips\|aarch64\|all`. | [Validation and packaging](/guides/validation-and-packaging) |
| `build-backend` | `npx mndw build-backend [<plugin-dir>]` builds the plugin's backend (Go, Nim, C or C++). | [`mndw build-backend`](#mndw-build-backend) |
| `repo` | `npx mndw repo keygen\|entry\|verify\|publish` creates repository keys, builds an entry, verifies a repository and publishes a signed site folder. | [Publishing a repository](https://github.com/Eralde/mndw/blob/master/docs/plugin-repository-publishing.md) |

Every `--backend` works with every `--framework` and both `--type` values: the frontend comes from the framework's
starter, and the backend files and manifest entry from the backend. Without `--backend`, the starter has no backend
controls. A generated plugin package is named `mndw-plugin-<name>` and has `dev`, `validate`, `zip` and `test`
scripts.

For example, validate and package the `hello-widget` plugin folder from the plugins project:

```sh
npx mndw validate hello-widget
npx mndw pack hello-widget
npx mndw zip hello-widget
```

## `mndw build-backend`

```sh
npx mndw build-backend [<plugin-dir>]
```

Builds the plugin's backend for your machine into `backend/<binaryName>`. With `--target mipsel|mips|aarch64` and
`--out-dir <dir>`, given together, it cross-builds for a router instead: the binary goes to `<dir>/<binaryName>`, next
to a `backend-artifact.json` that `mndw zip` reads. The plugin directory defaults to the current one.

A Go cross build also writes `THIRD_PARTY_LICENSES` into `<dir>`: the Go license, then the name, version and license
text of each module from outside the plugin that the binary links. The licenses come from the module cache, or from
`vendor/` when `vendor/modules.txt` exists. A module replaced by a local directory is included when that directory has
a `LICENSE`, `COPYING` or `NOTICE` file, and left out when it has none. A backend that links only the Go standard
library gets the Go license alone. `mndw zip` puts the file at the archive root.

The build reads `mndw.backend` in the plugin's `package.json`:

| Field | Meaning |
| --- | --- |
| `binaryName` | Optional file name of the built binary, without a directory. For a `service` backend whose command is `backend/<name>`, it defaults to `<name>`; otherwise set it. An explicit value must match that name unless `mndw.backendAssets` lists `backend/<binaryName>`, which allows a wrapper command to start a differently named binary. |
| `entryPackage` | Relative path under `backend/`: the Go package, the Nim main file, or the C and C++ source directory (`.` for `backend/` itself). |
| `language` | `"go"` (the default), `"nim"`, `"c"` or `"cpp"`. |

The `mndw` block accepts only the keys listed here and in
[plugin package metadata](/guides/validation-and-packaging#plugin-package-metadata); a misspelled key or a value of
the wrong type is an error.

### C and C++ backends

`"c"` and `"cpp"` build the same way. Every `*.c` file (as C11) and `*.cpp` file (as C++20) under
`backend/<entryPackage>/` is compiled, in subdirectories too. Files and directories whose names start with a dot are
skipped, and symbolic links are not followed. A directory without sources is an error.

The mndw core comes with `@mndw/cli` and is compiled into every binary: `mndw_core.cpp` speaks the host protocol, and
`mndw_run.c` is its optional event loop. Include `mndw_core.h` to call the C interface directly. C++ sources use
`mndw.hpp` for the wrapper and `mndw_json.hpp` for JSON helpers. The core reads and writes JSON with
yyjson 0.13.0, which is compiled in as C11 too. The include path holds the source directory, the core's header and
yyjson's `yyjson.h`.

Each target is one `zig build-exe` run with top-level `-flto -O ReleaseSmall -fstrip -static -lc -lc++`. Every source
group also gets `-flto -Wall -Wextra -ffunction-sections -fdata-sections`, its language standard, and yyjson's build
defines:
`-DYYJSON_DISABLE_INCR_READER=1 -DYYJSON_DISABLE_NON_STANDARD=1 -DYYJSON_DISABLE_FAST_FP_CONV=1`. Your own flags,
defines and libraries cannot be added yet. The binary is static, so it runs on the router as it is.

MIPS and MIPSel links add a temporary linker script with `-T` that discards `.pdr`, the procedure-descriptor section:
`SECTIONS { /DISCARD/ : { *(.pdr) } } INSERT AFTER .text;`. Other targets do not get this script.

The only toolchain is Zig 0.17.1, for both languages and every target; no system C compiler is used. `ZIG` names
another Zig binary. A native build, without `--target`, works on Linux only, because `mndw_run.c` uses Linux socket
flags. On another system, cross-build with `--target` and run the result on the router. The native build also uses
musl, linked statically, like the router builds.

Zig keeps the musl and libc++ it builds for each target in its global cache: its default place, or
`ZIG_GLOBAL_CACHE_DIR` when set. The cache holds 200 to 300 MB for the three targets. Each build uses a temporary
local cache and removes it at the end.

The table gives measured final-link times for a second build with a warm Zig global cache. It is one sample per pair,
not the full backend build time:

| Backend | LTO | aarch64 | mips | mipsel |
| --- | --- | ---: | ---: | ---: |
| C template | off | 2.81 s | 1.32 s | 2.44 s |
| C template | on | 2.83 s | 2.45 s | 2.42 s |
| C++ backend (0.5.0 measurement) | off | 2.90 s | 2.68 s | 2.73 s |
| C++ backend (0.5.0 measurement) | on | 4.58 s | 4.17 s | 4.67 s |
| Nim backend (0.5.0 measurement) | off | 0.06 s | 0.05 s | 0.06 s |
| Nim backend (0.5.0 measurement) | on | 4.81 s | 4.16 s | 4.19 s |

Nim's times cover the final `zig cc` link only; Nim regeneration and C compilation are outside that measurement.
The C++ and Nim rows were measured on 0.5.0 example backends.

### Nim backend flags

The Nim builder uses `--cc:clang` with the CLI's Zig wrapper, `-d:release --opt:size --mm:orc --threads:off`,
`--passC:-flto`, and `--passL:-flto`. Cross builds also set `--os:linux --cpu:<target>` and static-link flags. MIPS
and MIPSel add `--passL:-Wl,-T,<temporary-discard-pdr.ld>` to remove `.pdr`.

## `mndw test-backend`

```sh
npx mndw test-backend <plugin-dir> --scenario <file> [--daemon <path>] [-- <command> [args...]]
```

Runs the plugin's hosted backend under the test host: the real `mndwd` host with scripted programs and a fake clock,
and no router. The test host is a mode of `mndwd backend host`; the command starts it, waits until it listens, runs
your test against it and stops it. Linux and macOS only; on Windows the host prints one line and exits, and the
command exits with its code.

The backend must be hosted: `backend.kind` is `"service"` and `backend.runtime` is `"native-guest"` or
`"embedded-lua"`.
Any other backend is refused with an error that names the field.

| Option | Meaning |
| --- | --- |
| `--scenario <file>` | Required. The scenario file: what each program prints and when, and how it exits. |
| `--daemon <path>` | The `mndwd` binary to run. |
| `-- <command> [args...]` | A test to run against the host. `--` is required; everything after it is the command. A command given without `--` is refused. |

**Which `mndwd`.** The first that applies:

1. `--daemon <path>`;
2. the `MNDW_DAEMON_BINARY` environment variable;
3. the binary shipped with `@mndw/cli` for your platform.

A path that does not exist or is not a regular file is an error that names the path and which of the three it came from.

**With a command.** The command runs with your environment plus `MNDW_TEST_BACKEND_SOCKET`, the Unix socket of the
test host. The test sends HTTP and WebSocket requests for the plugin's routes to that socket. When the command
ends, the host is stopped and `mndw test-backend` exits with the command's exit code (1 if a signal killed it).

```sh
npx mndw test-backend my-plugin --scenario test/scenario.json -- node test/check.js
```

**Without a command.** It prints `test host ready on <socket>` and runs until SIGINT or SIGTERM, then stops the host.
Use the printed socket from another terminal.

The host is stopped with SIGTERM, and with SIGKILL if it is still running after 5 s. A second SIGINT or SIGTERM
makes it SIGKILL at once. The host also exits when `mndw test-backend` dies
without cleaning up (for example, killed with SIGKILL by a CI timeout); the temp directories stay in that case.

**Exit codes.**

| Code | When |
| --- | --- |
| the command's | A command was given and it ended on its own. |
| 0 | No command was given and you stopped it with SIGINT or SIGTERM. |
| the host's | The host exited before it was ready (a non-zero code; 1 for code 0 or a signal). |
| 1 | The command was killed by a signal; you stopped it with SIGINT or SIGTERM while the command ran or before the host was ready; the host died while the command ran; the host was not ready after 10 s; or any usage error (not a hosted backend, missing binary or scenario, a socket path of 100 bytes or more, `--daemon` or the scenario not being a regular file). |

The host's own messages go to the standard error of `mndw test-backend`. The socket lives in a temporary directory
that is removed when the command ends; when its path is too long, set `TMPDIR` to a shorter directory.

### The test host

The test host exposes `POST /_mndw/test/clock` on the same Unix socket as the plugin routes. Send a JSON body with a
non-negative `advanceMs` value; a successful step answers with the new time, for example
`{"nowMs":5000}`. Other methods return 405, and a missing field or invalid body returns 400. The fake clock starts
at the Unix epoch, so `mndw.time()` returns epoch time plus the steps you send.

```sh
curl --unix-socket "$MNDW_TEST_BACKEND_SOCKET" -H 'content-type: application/json' \
  -d '{"advanceMs":5000}' http://localhost/_mndw/test/clock
```

The host fires timers due at the new time before it answers. The plugin's timer handlers run just after the
response, so poll the route or state your test is checking until it reflects the step.

A backend that declares `history.series` gets history from the test host too: a store in a temporary folder, with
Background telemetry on and the series of the manifest declared. The store uses the same fake clock as the host: it
starts at the Unix epoch and moves only when you step it. The rate limit of 10 history calls a second and 60 events a
minute follows that clock, so step it between repeated calls. The history is lost when the command ends. See
[History](/guides/history#mndw-dev-and-mndw-test-backend).

Each scenario file describes one program by name. Output delays are relative to the preceding output line; the
optional exit delay is relative to the last output. For example:

```json
{
  "program": "traceroute",
  "output": [
    { "afterMs": 1000, "stdout": "hop 1\n" },
    { "afterMs": 1000, "stdout": "hop 2\n" }
  ],
  "exit": { "afterMs": 0, "code": 0 }
}
```

`"notFound": true` makes the named program fail to start as if it were missing.
`startDelayMs` uses real time and counts against the host's real start timeout.
Each output entry may write `stdout` or `stderr`; without an `exit` entry, the program runs until it is stopped.
The plugin's own `backend/` paths run locally; bare program names match the scenario file and run scripted.

When running `mndwd backend host --test` by hand, keep its stdin open so the host stays alive; for example, pipe
from `tail -f /dev/null`. `mndw test-backend` holds that pipe for you.

## `mndw repo`

The repository commands create keys for and work with a signed static plugin repository. They use the usign Ed25519
key and signature format; the daemon verifies the same files. See
[publishing a repository](https://github.com/Eralde/mndw/blob/master/docs/plugin-repository-publishing.md) for the
maintainer runbook.

### `mndw repo keygen`

```text
npx mndw repo keygen [--key-file <path>] [--public-key-file <path>] [--url <address>]
```

Creates an Ed25519 usign key pair: an encrypted secret key file and a plain usign `.pub` file. Existing files are
never overwritten.

| Option | Default | Meaning |
| --- | --- | --- |
| `--key-file <path>` | `mndw-repo-key.json` | Encrypted secret key output, mode `0600`. |
| `--public-key-file <path>` | `mndw-repo.pub` | Plain usign public key output, mode `0644`. |
| `--url <address>` | none | Repository address for a ready `Device setting:` line (http or https, ending in `/`). |

On a terminal the command prompts for a passphrase twice without echoing it. `MNDW_REPO_PASSPHRASE` supplies the
passphrase without a prompt for scripts and tests; an empty value is refused. The passphrase is not stored; a wrong
passphrase or an altered key file fails with `Unable to decrypt repository key file; check passphrase or file
integrity`.

It prints `Encrypted key: <path>`, `Public key: <path>`, `Key ID: <16 hex>` (the usign fingerprint, the same value
as `usign -F`) and `Key part: #ed25519:<base64 public key>`. Append that key part after the repository's own address
to form a device setting `<address>#ed25519:<base64 public key>`, or paste the `.pub` file or key line into the
**Public key** field and enter the address separately, because the address in a device line overrides the
**Repository address** field. With `--url <address>`, it prints the ready `Device setting: <address>#ed25519:<base64
public key>` line instead. The address must be an `http` or `https` base address ending in `/`. The official keys are
compiled into mndw, so keygen output is for a staging or other repository.

### `mndw repo entry`

```text
npx mndw repo entry <archives...>
```

Prints the repository index JSON entry for one plugin version built from one or more `mndw zip` archives. All
archives must contain the same plugin name, version, `mndw.lock.json` SDK level, manifest and catalog texts. It:

- validates `manifest.json` with the manifest schema, reads the `mndw` level from `mndw.lock.json`'s `sdkVersion`,
  and reads `mndw-artifact.json`; every backend file in it must exist with its SHA-256 and the ELF target matching;
- refuses a manifest with `icon` when the archive was built for mndw 0.8 or older (raise `@mndw/sdk` to 0.9, then
  build again), and when the icon file is missing from the archive or fails the SVG check;
- reads `texts` for `en` and `ru` from the declared locale catalogs;
- reads the archive target from `mndw-artifact.json` (`backend.target`, when present); backend programs must match
  that target (ELF for `aarch64`, `mips` or `mipsel`) or be shebang/embedded-Lua scripts; an archive without a
  compiled backend target gives `any`;
- folds several frontend-only archives into one `any` record only when their unpacked entries are identical;
- refuses duplicate targets, mixing `any` with a named target, archives over 10 MiB, zip64 archives, duplicate or
  unsafe entry paths (absolute paths, `..`, backslashes), more than 2000 entries, and more than 64 MiB of unpacked
  content.

The output has `version`, `mndw`, `manifest`, `texts` and `archives` records with repository path
`archives/<name>/<version>/<name>-<version>-<target>.zip`, size and SHA-256. `mndw repo publish` adds
`publishedAt` and `sourceCommit` for the site.

### `mndw repo verify`

```text
npx mndw repo verify <folder-or-address> [--key <public-key-or-file>]
```

| Option | Meaning |
| --- | --- |
| `--key <public-key-or-file>` | A `.pub` file path, the base64 key line, or `ed25519:<base64>`. Required for a local folder. For an `http`/`https` address the key may instead be in the URL fragment `#ed25519:<base64>`; do not pass both. |

Checks `index.json` and `index.json.sig` (signature, format and schema, revoked signing key), then every archive
listed in the index (presence, size and SHA-256) in the folder or at the index's archive base/repository address.
An archive for a yanked version may be absent; if present, its size and SHA-256 are still checked. On success it
prints one line: `Verified <name>: key <keyId>, <plugins> plugins, <versions> versions, <archives> archives`. When
archives of withdrawn versions are missing, the line adds `, 1 archive missing from withdrawn versions` or
`, <count> archives missing from withdrawn versions` for counts other than one. An expired index prints
`Warning: repository index expired at <time>` to standard error and still exits 0. It exits 1 on failure: bad
signature, unknown or revoked key, invalid or unsupported index, oversized file, missing archive of a version that
is not yanked, or archive size/SHA-256 mismatch. Remote checks allow only HTTP and HTTPS, follow at most 5 redirects,
refuse an `https` to `http` downgrade, time out after 20 seconds per request, and read at most 1 MiB of index, 4 KiB
of signature and 10 MiB of each archive.

### `mndw repo publish`

```text
npx mndw repo publish --site <folder> --key <file> --public-key <file>
  [--previous-public-key <file>] [--revoke <keyId>...]
  [--add <paths...> --source-commit <sha> | --refresh]
```

| Option | Required | Meaning |
| --- | --- | --- |
| `--site <folder>` | yes | Local site clone; must exist and contain `mndw-repo.json`. |
| `--key <file>` | yes | Encrypted repository secret key file from `mndw repo keygen`. |
| `--public-key <file>` | yes | Matching usign public key file; its key id must match the key file. It verifies the published index, unless `--previous-public-key` is given, and the new index. |
| `--previous-public-key <file>` | no | Public key file of the key that signed the published index. Use it to change the signing key. It must differ from `--public-key` and needs a published index in the site folder. |
| `--revoke <keyId>` | no | Adds a key id (16 lowercase hex characters) to `revokedKeys`. Repeat it for more ids. The signing key cannot be revoked. A revocation is never removed: every later publication keeps it. |
| `--add <paths...>` | one of `--add` / `--refresh` | `.zip` archive files or folders scanned recursively for `.zip` files; symlinks are refused. Cannot be combined with `--refresh`. |
| `--source-commit <sha>` | with `--add` | Lowercase 40- or 64-digit hex commit SHA stored on each added version. |
| `--refresh` | one of `--add` / `--refresh` | Re-sign the published content with a new serial and renewed dates; needs a published index and no `--add`. |

`mndw-repo.json` supplies the repository metadata and plugin ownership: `name`, `homepage` (a clean `http` or
`https` URL), optional `keepPerLevel` (positive integer, default `1`, the number of newest non-yanked versions kept
per plugin for each `mndw` level), and `plugins` keyed by plugin name. Yanked versions stay in the index and do not
use a retention slot; a plugin whose versions are all yanked stays in the index. Each plugin value has `author`
(`{id, name}`; id matches `^[a-z0-9][a-z0-9-]*$`), `source` (a clean `https` URL) and `license`. Every added
plugin needs an entry.

With a published `index.json`/`index.json.sig`, the command verifies the signature with `--previous-public-key`
(`--public-key` when it is not given) and reads the index; a first publication with neither file prints `Warning: this
is the first publication; no signed starting index exists.` It refuses a folder with only one of the two files, an
index written by a newer mndw (unknown fields), a bad signature or a revoked signing key. It refuses a missing archive
for any version that is not yanked; a missing archive for a yanked version is allowed. With `--add` it builds entries
from the archives using the same checks as `mndw repo entry`, refuses duplicate versions, a version not higher than the
latest published version of its `mndw` level, a changed published version or manifest, and a changed `author.id`, and
prunes non-yanked versions beyond `keepPerLevel` together with their archives. Yanked entries and their archive records
stay in the index. The publication that adds a yank mark keeps its archive; `mndw repo yank` can publish the mark when
that archive or another archive is already gone. The next `--add` or `--refresh` removes archives for yanked versions
from the site folder. Archive records remain unchanged, and an archive that is already absent is accepted.

It prints the change list, then asks `Publish serial <N>? [y/N]`; only `y` (case-insensitive) continues. Any other
answer prints `Canceled; no repository files were written.` and exits 1. It then asks for the key passphrase
unless `MNDW_REPO_PASSPHRASE` is set, signs `index.json` with `serial` = published serial + 1, `generatedAt` = now,
`expiresAt` = now + 180 days, and `revokedKeys` = the published list plus the `--revoke` ids, and verifies the new
signature. The change list shows a changed signing key as `~ signing key: <old id> → <new id>` and each new revocation
as `! revoke key <id>`. `--previous-public-key` and `--revoke` go with `--add` or `--refresh`. The
[maintainer runbook](https://github.com/Eralde/mndw/blob/master/docs/plugin-repository-publishing.md) says how to use
them when a key is lost or leaked. It writes
the archives, public pages (`index.html`, `plugins/<name>/index.html`, `authors/<id>/index.html`, and Russian
copies under `ru/`), `index.json.sig` and `index.json`, each through a temporary file and a rename with the index
last, removes pruned archives and archives of previously yanked versions, and restores the previous files if a write
fails. It prints the `git diff --stat`, `git add -A`, `git commit -m ...` and `git push` commands and the site path;
it never commits or pushes by itself.
`--refresh` applies the current `mndw-repo.json` metadata and `keepPerLevel` pruning, keeps retained plugins,
non-yanked versions, every yanked version and each retained version's `publishedAt`, increments the serial, and sets
new `generatedAt` and `expiresAt` dates. It removes archives of yanked versions while preserving their index records.
