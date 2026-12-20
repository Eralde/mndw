# demo-page

A page plugin that shows the context the host passes to every plugin: instance
id, device name and vendor, a host ticker, and a counter saved in per-instance
storage. It also adds a small dashboard tile: one plugin, two surfaces.

## Page and tile

`createInstance` serves both surfaces and branches on `ctx.kind`:

- `'page'` mounts the page described below, with the instance id
  `demo-page:page`.
- `'widget'` mounts the tile: its own instance id, a short hint, and a button
  that calls `ctx.navigation.navigate({kind: 'plugin-page', plugin: 'demo-page'})`
  to open the page. The tile does not read or write storage.

The tile exists because the manifest carries a `widget` block next to
`"type": "page"` (its `size` is the tile's grid size). The page keeps its
sidebar item. The block needs mndw 0.7 or later; older versions refuse it.

## What it uses

- Async `createInstance(container, ctx)` returning `PluginInstance`; direct DOM
  rendering, a bundled `src/index.css` stylesheet, and the shared `mndw-button`
  element.
- `ctx.instanceId`, `ctx.device.info.deviceName`, and `ctx.device.info.vendor`.
- `ctx.storage.instance.get` and `set` for the saved counter and its translated
  restored and saved notice.
- `ctx.timers.createTicker()` with `tick$` and `start(1000)`.
- `bindLocale` to re-render strings when the host locale changes.
- A page manifest (`"type": "page"`, `"route": "/demo"`) with a `widget`
  block for the tile.
- `ctx.kind` to pick the page or the tile, and `ctx.navigation.navigate` from
  the tile.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/demo-page
pnpm --filter @mndw/example-demo-page test
```

Open `/demo` in the development host; add the plugin from "Add widget" on the
dashboard for the tile. No router or backend is needed. The page
packages like any other plugin; the CLI reference below covers `validate`,
`pack`, and `zip`.

## Read next

- [Plugin anatomy](../../../docs/plugin-author/guides/plugin-anatomy.md)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [Manifest guide](../../../docs/plugin-author/guides/manifest.md)
- [CLI commands](../../../docs/plugin-author/reference/cli.md)
- [All examples](../README.md)
