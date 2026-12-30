# Plugin anatomy

A plugin combines a manifest, a frontend entry, and optionally a backend. The scaffold gives each part a place in a
regular Node.js project.

## What a plugin contains

The [`manifest.json`](/guides/manifest) identifies the plugin, selects `widget` or `page`, points to its entry, lists
requested capabilities, and declares any backend commands. Capabilities do not sandbox plugin code; see the
[manifest trust guidance](/guides/manifest#capabilities-and-trust). The frontend entry exports
`createInstance(container, ctx)`. The host calls it with a DOM container and `PluginContext`; it returns a
`PluginInstance` with `unmount()`. A widget reads its tile's size from `ctx.tile.size`, which works in the desktop grid
and in the mobile layout; see the [tile size guide](/guides/tile-size). The older `onResize()` is deprecated. See the
[frontend lifecycle guide](/guides/frontend-lifecycle).

A backend is optional. The [backend guide](/guides/backends) compares the kinds and runtimes. A backend exposes
declared routes through the typed `ctx.backend` client; device management calls use `ctx.device.rci` through the
host; see the [RCI API guide](/guides/rci-api).
`mndw create` adds backend controls to the starter only with `--backend`; a plugin without one shows its title and
device name.
Backend commands must use relative paths under `backend/`, and the daemon does not serve files in that directory as
browser assets.

## What the host provides

`PluginContext` is passed to `createInstance` and exposes host services:

- `device.rci` queues device operations and `device.info` provides a device snapshot; `backend` always exists and reports `BACKEND_NOT_DECLARED` when the manifest has no backend. See the
  [RCI API guide](/guides/rci-api) and [shell backend guide](/guides/shell-backend).
- `storage.shared` keeps the plugin's data on the device, the same for every browser; `storage.instance` keeps the
  choices of one tile or page in this browser. Both can fail (`shared` with a `PluginStorageError`), so catch their
  errors; see [where plugin data lives](/guides/frontend-lifecycle#where-plugin-data-lives). `appearance.theme` and
  `appearance.palette` provide current values and observable updates through `appearance.theme$` and
  `appearance.palette$`; `i18n.locale$` emits the active locale after its catalog is applied. See the
  [frontend lifecycle guide](/guides/frontend-lifecycle).
- `telemetry` fetches projected data; `events` always exists, while subscriptions require matching manifest event capabilities.
- `overlay` presents modals and drawers, `toast` shows brief plugin-labeled notifications, and
  `timers.createTicker()` creates a host-managed ticker.
- `pageRoute` provides navigation within page plugins. The host draws each widget's tile title; use `tile.setTitle`
  (`ctx.tile.setTitle(ctx.i18n.t('title'))`) to set its translated value on mount and when the locale changes. Do not
  draw a second widget title inside the plugin. Pages should keep their own visible `<h1>` heading; widgets start their
  own headings at `<h3>`, because the host draws the tile title as an `<h2>`.
- A page plugin may also declare a dashboard tile with a `widget` block in its manifest. It is still one plugin with
  one `createInstance`: the host passes `ctx.kind === 'widget'` when it mounts the tile and `ctx.kind === 'page'` when
  it mounts the page. See [A page with a dashboard tile](/guides/manifest#a-page-with-a-dashboard-tile).

The SDK reference documents the complete [`PluginContext`](/api/sdk#plugincontext) contract.

## A plugin's path

Edit the source and manifest, run `mndw pack` to build frontend assets and stage runtime files in `dist/`, then run
`mndw zip` to create the upload archive. Install the ZIP in the dashboard with
**Settings → Plugins → Add plugin → Install from file**. A new plugin waits for the person's confirmation before it
runs, with or without a backend; a backend adds its settings to what the person reviews. The [validation and packaging
guide](/guides/validation-and-packaging) covers the archive, and [install mndw](/install) covers the dashboard setup.
On the router, `mndwd` serves plugin files and runs or proxies the declared backend.

## Scaffold tree

This is the `hello-widget` scaffold with a shell backend:

<!-- docs-check: scaffold hello-widget --type widget --framework svelte --backend sh -->
```text
hello-widget/
  backend/
    main.sh
  i18n/
    en.json
    ru.json
  manifest.json
  package.json
  src/
    App.svelte
    index.ts
    l10n.test.ts
  svelte.config.js
  tsconfig.json
  vitest.config.ts
```

- `backend/main.sh` handles the scaffold's shell route.
- `i18n/en.json` and `i18n/ru.json` hold the English and Russian catalogs.
- `manifest.json` declares the plugin identity, entry, and backend route.
- `package.json` is the plugin npm package manifest; it is named `mndw-plugin-<name>`, defines `dev`, `validate`,
  `zip`, and `test` scripts, and lists `@mndw/sdk`, `@mndw/ui`, the framework wrapper such as `@mndw/ui-svelte`, and
  the build and test tools.
- `src/App.svelte` implements the widget view.
- `src/index.ts` exports the frontend plugin entry.
- `src/l10n.test.ts` checks that the generated view updates when the locale changes.
- `svelte.config.js` configures the Svelte compiler.
- `tsconfig.json` enables typed linting for plugin `.ts` and `.svelte` files.
- `vitest.config.ts` configures the scaffold's test runner.


## Example plugins

Built-in plugins live in `plugins/builtin/`, and uploadable examples live in `plugins/examples/`. The
[mndw-examples repository](https://github.com/Eralde/mndw-examples) contains the uploadable `ping-widget`,
`device-traffic-widget`, `iperf-widget`, `smart-page`, and `device-backup` examples. The
[in-repo example list](https://github.com/Eralde/mndw/blob/master/plugins/examples/README.md) describes the remaining
examples; backend host tests live under `plugins/tests/`.
