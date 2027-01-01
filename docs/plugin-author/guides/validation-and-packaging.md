# Validation and packaging

Use three CLI commands for the source-to-upload flow:

| Command | What it does | Default output |
| --- | --- | --- |
| `mndw validate <plugin-dir>` | Checks the manifest, source entry, locale catalogs, the `icon` file, and the styles built from source. CSS scope violations are warnings. | No generated output. |
| `mndw pack <plugin-dir>` | Builds the frontend and stages declared runtime files. | `<plugin-dir>/dist/` |
| `mndw zip <plugin-dir>` | Packs, then creates an upload archive. A compiled backend needs `--target`. | `<plugin-dir>/<plugin-name>.zip`, or `<plugin-name>-<target>.zip` with `--target` on a plugin with a compiled backend |

Run these commands from the plugins project, passing the plugin folder as the argument:

```bash
npx mndw validate hello-widget
npx mndw pack hello-widget
npx mndw zip hello-widget
```

`pack` emits the manifest, bundled entry, optional `index.css`, `mndw.lock.json`, artifact metadata,
declared runtime assets, and the manifest's `icon` file in `dist/`. It does not create an upload ZIP. `zip` creates an archive
whose root contains `manifest.json`; it does not wrap the files in a `dist/` directory. Hidden files
are excluded. Both `dist/` and `*.zip` are ignored generated output in this repository; edit source
and manifest, then regenerate instead of editing generated files.

### Backend targets

A plugin that declares `mndw.backendBuildScript` has a compiled backend (Go, C, C++ or Nim). `mndw zip` cross-builds it
for the router instead of your machine, so it needs `--target mipsel|mips|aarch64|all`. Without the flag it stops with
a hint and writes nothing.

```bash
npx mndw zip my-page --target all
```

Each archive is named `<plugin-name>-<target>.zip`; install the one that matches your device. The device architecture is
one of `aarch64`, `mips` or `mipsel`; the [install guide](/install) names the three architectures the installer
detects. With `all`, no archive is written unless every target builds. `--output` works with a single target only.
The pack output directory (`dist/` by default) is shared by all targets, so after `all` it holds the last target
built. Plugins without a backend build script ignore `--target` and produce the usual `<plugin-name>.zip`.

Build with Go 1.26.2 or later (`go version`). Go 1.26.0 and 1.26.1 produce `mips` and `mipsel` binaries that crash at
startup on Linux kernels before 5.0 ([golang/go#77730](https://github.com/golang/go/issues/77730)).

The daemon rejects an upload whose backend binary is built for another architecture (or for macOS or Windows) with
`BACKEND_ARCH_MISMATCH`. Shell scripts are not checked.

### Script blocking warnings

`mndw validate`, `mndw pack` and `mndw zip` warn when the plugin, or a package it bundles, imports a script from an
`http://` or `https://` address, or calls `eval` or `new Function`, because mndw 0.9 blocks both in the browser. The
warning names the plugin file or the package. It never fails the command: a package may carry such a call in code your
plugin never runs. Install the package and bundle it instead of importing it from an address; see the
[content security policy guide](/guides/content-security-policy) for what to write instead of `eval`.

`mndw pack` also finishes the compilation of Angular libraries that the plugin bundles, such as `@angular/forms`. Pack
such a plugin again with the 0.9 CLI; see [Upgrading to 0.9](/guides/upgrading-to-0-9#pack-an-angular-plugin-again).

### Removal script warnings

When the manifest declares `backend.removeCommand` and the file is a shell script, the same commands warn about a
recursive `rm` and a missing `set -u`. They never fail the command. What to do about each is in
[Removal script](/guides/removal-script#warnings-of-the-cli).

### CSS selector warnings

Validation builds the plugin's production entry in memory with the same toolchain as `pack`, so it checks the styles
the sources emit even before `dist/` exists; a previous `dist/index.css` is never read. The last line says
`(styles checked)` when the build emitted CSS, `(no styles)` when it emitted none, and
`(component styles not checked)` for Angular, whose AOT build inlines component styles into the script bundle where
the CSS check cannot see them. A build that cannot run fails validation with the file, line and column of each
problem instead of passing without a style check.

Validation checks the built selectors and warns when one is not scoped beneath the plugin root class, such as
`.status-widget`. Warnings do not make validation fail. The check accepts the host's
`data-mndw-tile-width`, `data-mndw-tile-height` and `data-mndw-tile-layout` attributes in front of a selector that
starts with your root class, such as `[data-mndw-tile-height='short'] .status-widget .note`; see
[tile size](/guides/tile-size#follow-the-size-with-css). Selectors for
third-party CSS can be allowlisted in `package.json`:

```json
{
  "mndw": {
    "cssSelectorAllowlist": [".vendor-chart", ".vendor-chart__tooltip"]
  }
}
```

Each entry is an exact selector string. Keep the list limited to selectors supplied by dependencies;
plugin-authored selectors should use the prefix described in [styling and UI](styling-and-ui.md).

### Plugin package metadata

The `mndw` block of a plugin's `package.json` is checked against a schema. An unknown key, such as a misspelled
`cssSelectorAllowlist`, and a value of the wrong type both fail validation with the key path in the message. The block
accepts:

| Key | Type | Meaning |
| --- | --- | --- |
| `productionEntry` | string | TypeScript source entry whose output replaces `src/index.ts` in `pack`. |
| `backendBuildScript` | string | Script name that builds a compiled backend. |
| `backendAssets` | non-empty string list | Extra backend files to stage in `dist/`. |
| `backend` | object | Compiled backend metadata; see [`mndw build-backend`](/reference/cli#mndw-build-backend). |
| `cssSelectorAllowlist` | string list | Exact selectors validation may accept outside the plugin scope. |

ZIP entries for backend commands declared in the manifest use mode `0755`, so the device can execute
them after installation.

## Versions and compatibility

All `@mndw/*` packages share the product version; while the product is `0.x`, breaking API, manifest, or protocol
changes bump the minor version. See [package versioning](/guides/project-setup#package-versioning) for the coordinated
upgrade rule. In `mndw.lock.json`, `mndw pack` records the exact SDK version and the version of each shared
dependency that the bundle imports. Later versions of mndw may add values to the unions and error codes of the SDK.
Handle a value you do not know with a default branch.

## Updating a plugin

Install a new ZIP for an installed user plugin with **Settings → Plugins → Add plugin → Install from file**. The
current version keeps running while the update waits for approval. Approving swaps the files and starts the new
version. The backend receives shutdown reason `upgrade`; keep router objects available across that restart and recreate
process-local state when the new version starts. A deletion sends `remove` instead.

The daemon asks for approval when backend files or settings change, when the update adds a capability, or when files
the backend can read change:

- For a Lua backend on both versions with no `exec:` capability on either, only regular files under `backend/` count.
- For native or shell backends, or either version declaring `exec:`, every regular plugin file counts except
  `manifest.json` and `mndw.lock.json`.
- Backend settings include kind, runtime, protocol version, command, arguments, packages, host services, route commands,
  and every field of a public route. A binary rebuild changes a backend file, so it always asks for approval.

Removing capabilities or dropping the backend does not need approval. Files outside `backend/` do not need approval
under the Lua-only scope. A running `exec` script is not waited for during the swap; avoid relying on its plugin
directory path after an update begins.

The dashboard never blocks a plugin for its versions. When a plugin was built for another major version of the SDK
or of a host-shared dependency, the approval dialog says so under **Version compatibility**, and after the install its
row in **Settings → Plugins** shows a warning; the plugin still installs and loads.

## Shared dependencies and D3

The CLI externalizes host-provided packages during packing. `@rci-tools/core`, `@rci-tools/interfaces`, `rxjs`,
`rxjs/operators`, `hash-wasm`, `d3`, and `@mndw/ui` are shared across plugins; Vue plugins also externalize `vue`, and
Angular plugins externalize `zone.js`, `@angular/core`, `@angular/common`, `@angular/platform-browser`, and
`@angular/compiler`. The host supplies versioned bundles for these imports. A plugin no longer needs to import
`@angular/compiler`, because `mndw pack` compiles it. If the import is still in your code, it stays in the package and
the browser downloads the compiler.

The host import map provides only those exact entries. A static import of an unprovided entry, such as `rxjs/ajax`,
`@angular/common/http` or `@mndw/ui/styles.css`, cannot load in the browser: `mndw pack`, `mndw zip` and
`mndw validate` stop with an error naming the file and import. The error names the entries the host provides for that
package. Replace the import with one of them or remove it. The host already loads `@mndw/ui/styles.css`, so a plugin
never needs to import it. `mndw dev` does not check this: it replaces only the exact shared names, so Vite serves
`rxjs/ajax` from `node_modules` and the plugin works until it is packed.

An optional `require()` inside `try`, a CSS `@import` or URL, and a dynamic import of an unprovided entry only warn:
the plugin still loads, while that code or stylesheet fails or is skipped when it runs.

The host provides the complete `d3@7.9.0` package as one shared bundle. Import its namespace and keep `d3` and
`@types/d3` in plugin `devDependencies` for local type checking and tests:

```js
import * as d3 from 'd3';
```

Official D3 APIs, including `zoom`, come from that namespace. Third-party extensions such as `d3-dag` are not host
provided and remain bundled with the plugin. Packages outside the shared-dependency list follow that same rule.

### Workers

`mndw pack` bundles a worker whose address is written out in the call:

```ts
const worker = new Worker(new URL('./ticker.worker.ts', import.meta.url), {type: 'module'});
```

`SharedWorker` and `globalThis.Worker` work too. The worker file may be a `.ts`, `.js` or `.mjs` file, in the
plugin's source or in a bundled library, in the same folder or a subfolder; the path is relative to the file that
starts it. `mndw pack` writes the worker beside the plugin entry as an ES module bundle and rewrites the address in
the plugin bundle. `mndw validate` checks workers too, and `mndw zip` includes them.

A module worker (`{type: 'module'}`) starts that bundle. A classic worker without `type: 'module'` starts it only when
the code is valid classic script: `export const …`, `import.meta` and top-level `await` are syntax errors there.
Imports are inlined into the bundle, but `importScripts('./other.js')` asks for a file that is not in the archive
unless the plugin backend serves it. A worker started by another worker is not packed: `mndw pack` warns and only the
outer worker is in the archive.

A worker does not receive the page's import map. `mndw pack` bundles the shared packages a worker imports into the
worker file instead of leaving them external. `@mndw/ui` in a worker needs the page, so it does not work there.

A computed address, a `new URL` stored in a constant or variable, or a template string with `${}` in the plugin's own
source is not packed. `mndw pack` warns and leaves the worker file out: the plugin loads, but the worker address
answers 404 on the device. Write the literal address inside `new Worker(new URL(…, import.meta.url), …)`. A computed
address in a package is not packed and says nothing. A site-root address such as `/api/plugins/<name>/worker.js` only
warns too: it is not packed, and it can work when the plugin's own backend serves it.

`mndw pack`, `mndw zip` and `mndw validate` stop with the file and line when a worker in the plugin's own source is
missing, is not a `.ts`, `.js` or `.mjs` file, points to another site, or would collide with the plugin entry or another
worker. The message says what to write instead. A problem in a bundled package only warns and the pack goes on; when
two packages would write the same worker output name, neither is packed and both warn. `mndw dev` serves source
through Vite, so a worker with a computed address may work while you develop and still not be in the packed plugin.

## Manual upload

**Install from file** in the dashboard is the recommended way. An authenticated manual request needs the persisted
dashboard port from `/opt/var/lib/mndw/frontend-port`, an active session cookie, and the CSRF header:

```sh
curl --cookie '<authenticated-session-cookie>' \
  -H 'X-Mndw-Csrf: 1' \
  --data-binary @my-widget.zip \
  http://<device>:<dashboard-port>/api/mgmt/upload
```

Each archive includes `mndw.lock.json` with the exact SDK version and the version of each shared dependency the
bundle imports.

## Before installing

1. Run the plugin's tests from its plugin folder, then run `mndw validate hello-widget` from the plugins project.
2. Run `mndw pack hello-widget` and inspect the output: confirm manifest/entry paths, locale files, CSS if
   expected, and every declared backend command are present.
3. Run `mndw zip hello-widget`; inspect the archive and confirm `manifest.json` is at its root, not under `dist/`.
4. Review the backend source and declared routes. Device approval runs backend code with daemon
   privileges; only install and approve code you trust.
5. Test read-only behavior first. Exercise device writes only with an intentional, reversible test
   and a real device you are authorized to modify. Packaging tests do not prove device behavior.

Install the generated ZIP with **Settings → Plugins → Add plugin → Install from file** (`mndw zip` prints the same
path); installation and approval happen on the device and are separate from local validation, packing, and
archiving. For
the complete source examples, see the [Hello widget](https://github.com/Eralde/mndw/tree/master/plugins/examples/hello-widget)
and [device-name widget](https://github.com/Eralde/mndw/tree/master/plugins/examples/rci-device-name-widget).
Return to the [plugin anatomy guide](/guides/plugin-anatomy) for the source/output file map.
