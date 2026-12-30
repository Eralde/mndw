# CLI and development

The `mndw` CLI is the plugin author loop. It validates the same manifest
contract used by the SDK and prepares the files consumed by the host and
daemon.

## Commands

```text
pnpm --filter @mndw/cli exec mndw create <name>       scaffold a plugin
pnpm --filter @mndw/cli exec mndw dev <plugin>        run source plugin with local host and daemon
pnpm --filter @mndw/cli exec mndw validate <path>     validate manifest and entry checks
pnpm --filter @mndw/cli exec mndw pack <path>         build an isolated loadable plugin directory
pnpm --filter @mndw/cli exec mndw zip <path>          pack and create an uploadable archive
pnpm --filter @mndw/cli exec mndw build-backend       build configured backend for current plugin
```

These commands target the private workspace checkout. Run them from the repository root; paths
passed to the CLI are resolved from `tooling/cli`.

Common `create` choices are widget or page, vanilla/Svelte/Vue/Angular, and an
optional shell backend. The generated project uses `@mndw/sdk` and the
`--mndw-*` design tokens.

## Pack pipeline

`mndw pack` performs these steps:

1. read and validate the source manifest;
2. detect or select the frontend framework;
3. resolve package `mndw.productionEntry`, defaulting to `src/index.ts`;
4. bundle the selected TypeScript source with esbuild;
5. externalize host-provided shared dependencies;
6. emit the entry and fixed `index.css` output;
7. copy declared backend commands once with executable mode;
8. write a validated manifest and `mndw.lock.json`;
9. atomically replace the output directory.

The packer reads backend commands before mutating output. It rejects traversal,
missing declared commands, and shared dependencies that leaked into the bundle.

Go plugins use a declarative backend build hook. Keep the hook name in
`mndw.backendBuildScript` and configure its binary in `mndw.backend`:

```json
{
  "scripts": {"build-backend": "mndw build-backend"},
  "mndw": {
    "backendBuildScript": "build-backend",
    "backend": {"binaryName": "food", "entryPackage": "./cmd/food"}
  }
}
```

`mndw build-backend` reads the artifact plugin id from `manifest.json` `name`,
then reads `binaryName` and `entryPackage` from `mndw.backend`. With no
arguments it builds a host binary. Cross builds require both
`--target <target>` and `--out-dir <dir>`.

`mndw pack` and `mndw zip --target` run the hook with the package manager that started `mndw`; otherwise with the
one whose lockfile is nearest to the plugin directory, and with `npm` when there is none.

`mndw zip` puts `manifest.json` at archive root. This lets the daemon validate
an archive without knowing the author's source directory layout.

## Lock file and externals

The lock file records the plugin version, framework, SDK version, and versions
of shared dependencies used during the build. Shared bundles are versioned and
resolved through one import map in development and production.

Host-provided packages include the base RCI/RxJS/hash-wasm/d3 set, with Vue and
Angular additions. Plugins should not bundle those packages. The packer checks
the esbuild metafile for leaks before staging output. Packages absent from the
shared-dependency table remain plugin-bundled, which lets plugins use extensions
such as `d3-dag` without waiting for a host change.

## Source development

`mndw dev <plugin>` starts an isolated local environment:

```text
plugin source
  ├─ Vite virtual module → host frontend
  └─ symlinked builtin dir → local mndwd backend commands/services
```

The CLI validates first, creates temporary data and plugin roots, starts
`mndwd --dev --opkg stub`, waits for `/api/mgmt/list`, and then starts the host.
Signals or child failure stop both processes and remove only the temporary
directories created for that run.

Dev builds Go, Nim, C, and C++ backends at startup and rebuilds them after source
changes. Native C/C++/Nim dev builds omit LTO; they need Linux and Zig 0.17.1,
with Nim 2.4.2 also required for Nim backends. On another host, dev warns once,
skips the native build, and still starts the frontend.

Source HMR is transactional. A valid compatible change remounts the candidate;
an invalid manifest, topology change, or remount failure leaves the prior
plugin live or reports that restart is required.

Plugins may keep development-only behavior in `src/index.ts`, which `mndw dev`
loads. To select a different production source, add this build-only setting to
`package.json`:

```json
"mndw": {"productionEntry": "src/index.prod.ts"}
```

`mndw pack` bundles only configured production source; manifest entry and output
filename stay unchanged. Configured file must be regular `.ts` below `src/`,
and `src/index.ts` must still exist because `mndw validate` requires it and
`mndw dev` loads it by path.

At repository level, `pnpm dev` packs built-in plugins from `src/index.ts`, starts
a local daemon, waits for readiness, and starts the host under one supervisor.
This keeps development-only behavior such as MWS mock data available. The
ordinary `pnpm build-builtin-plugins` command continues to pack configured
production entries. The existing `MNDW_HOST_DEVICE` value continues to select
the real network device for RCI/auth calls.

Uploadable examples still maintained in this repository live under
`plugins/examples`. Build their archives with `pnpm build-example-plugins`;
this produces one archive for every direct example directory with a manifest.
The `ping-widget`, `device-traffic-widget`, `iperf-widget`, `smart-page`, and `device-backup`
examples live in the [mndw-examples repository](https://github.com/Eralde/mndw-examples); their archives are on its
[release page](https://github.com/Eralde/mndw-examples/releases). Examples with
`mndw.backendBuildScript` and `mndw.backend` produce one target-labelled archive for each of
`aarch64`, `mips`, and `mipsel`; examples without a backend produce one archive.
Backend archives contain target-specific binaries. Every archive follows upload → approval;
a backend is activated after it.

## Author loop

Use this sequence for a new plugin:

```bash
pnpm --filter @mndw/cli exec mndw create hello --type widget --framework svelte --backend sh
pnpm --filter @mndw/cli exec mndw dev hello
pnpm --filter @mndw/cli exec mndw validate hello
pnpm --filter @mndw/cli exec mndw pack hello
pnpm --filter @mndw/cli exec mndw zip hello
```

The resulting zip can be installed with **Settings → Plugins → Add plugin → Install from file** in the host or through
the daemon management API. Every new zip, with or without a backend, remains staged until approval.
