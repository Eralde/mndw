# Set up the plugins project

Create plugins in a regular Node.js project. You do not need a repository clone or Go unless you choose a Go backend.

## Before you start

- Node.js 22 or newer.
- npm (pnpm or Yarn also work; see the package manager note below).
- Go only for a Go backend.
- A [supported router](/) reachable from your computer for the RCI tutorial. After creating its plugin folder, run
  `npx mndw dev rci-device-name-widget --addr <router>` to reach it through the local daemon; mndw does not need to be
  installed on the router for development.
- A router with mndw installed to install a finished plugin. See [Install mndw](/install).
- On Windows, WSL for backend development. Read the [Windows guide](/guides/windows).

## Create a project and install the CLI

Make a plugins project, then install the CLI as a development dependency:

```sh
mkdir my-plugins && cd my-plugins
npm init -y
npm i -D @mndw/cli
```

The `mndw` CLI comes from `@mndw/cli`, a development dependency of the plugins project. It is installed into
`node_modules/.bin`; there is no global install. Run it through the package manager with commands such as
`npx mndw create`.

With pnpm, use `pnpm add -D @mndw/cli` and `pnpm exec mndw …`. pnpm 11 or later stops that install with
`ERR_PNPM_IGNORED_BUILDS`; run `pnpm approve-builds esbuild @parcel/watcher` once in the plugins project to finish it.
With Yarn, use `yarn add -D @mndw/cli` and `yarn mndw …`. Yarn requires `nodeLinker: node-modules` in `.yarnrc.yml`;
Plug'n'Play is not supported.

## Create a plugin

Run the CLI from the plugins project (`my-plugins`). In an interactive terminal, choose a framework; Svelte is the
default. The plugin type defaults to `widget`.

```sh
npx mndw create hello-widget
```

Pass `--framework vanilla|svelte|vue|angular` or `--type widget|page` to choose directly. Add `--backend sh` for a shell
backend. A [Go backend](/guides/service-backend) requires Go installed. Add `--backend cpp` or `--backend c` for a C++
or C backend (see [C and C++ backend](/guides/cpp-backend)). Any `--backend` combines with any `--framework` and
`--type`. Add `--no-install` to create the files without installing their dependencies. Otherwise, the CLI installs them
with the package manager that invoked it. With pnpm 11 or later, the plugin folder also gets a `pnpm-workspace.yaml`
that lets pnpm run the install scripts of `esbuild` and `@parcel/watcher`; a plugin inside a pnpm workspace that lists
it uses that workspace's file instead.

A Svelte plugin is compiled with the `svelte` package in its own `node_modules`, so keep `svelte` in its
`devDependencies` (the starter does). Svelte 5.29 or newer is needed; Svelte 6 is not supported yet. `mndw dev` also
needs `@sveltejs/vite-plugin-svelte` in the plugin when its Svelte is not the one the CLI brings.

The starter shows backend controls only when you pass `--backend`; without a backend it renders the plugin title and
device name, and its test does not mention the backend client. The generated `package.json` is named
`mndw-plugin-<name>`, so a third-party plugin does not take the project's own npm scope. It defines four scripts:

| Script | Command |
| --- | --- |
| `dev` | `mndw dev .` |
| `validate` | `mndw validate .` |
| `zip` | `mndw zip .` |
| `test` | `vitest run` |

A compiled backend's `package.json` adds `build-backend`. Go's `test` script also runs `go test`; C, C++, Nim and Lua
add a `check-backend` script, and the compiled backends override `zip` with `mndw zip . --target all`.

For example, create a Svelte widget with a shell backend:

```sh
npx mndw create hello-widget --type widget --framework svelte --backend sh
```

The plugins project owns the CLI. Each plugin folder is a separate package with its own manifest, source files, and
`package.json`:

```text
my-plugins/
  package.json          # the CLI dependency
  hello-widget/
    manifest.json
    package.json        # this plugin's dependencies and scripts
    src/
      App.svelte
      index.ts
```

The CLI installs the matching platform package for `mndwd` as an optional dependency of `@mndw/cli`. `mndw dev`
builds Go, Nim, C, and C++ backends at startup and after source changes. Native C/C++/Nim dev builds omit LTO and
need Linux plus Zig 0.17.1; Nim also needs Nim 2.4.2. On another host, dev warns once, skips the native build, and
still starts the frontend. Go is needed only for a Go backend.

If npm reports that the platform package is missing after you reuse a `package-lock.json` made on another OS, delete
`package-lock.json` and `node_modules`, then run `npm install` again.

Next, try the [local development guide](/guides/local-development), the [Hello widget tutorial](/tutorials/hello-widget),
or the [RCI tutorial](/tutorials/rci-device-name-widget). For all CLI commands, see the [CLI reference](/reference/cli).


## Package versioning

All `@mndw/*` packages share the product version. `mndw create` uses a caret range based on the creating CLI version
for `@mndw/sdk`, `@mndw/cli`, `@mndw/ui`, and the selected UI adapter (for example, `^0.1.2`). While the product is
`0.x`, breaking API, manifest, or protocol changes bump the minor version. npm caret ranges on `0.x` stay within that
minor, so they receive fixes; moving to a new minor is a deliberate coordinated upgrade of all `@mndw/*` packages.
