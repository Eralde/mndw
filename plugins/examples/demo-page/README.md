# demo-page

A page plugin that shows the context the host passes to every plugin: instance
id, device name and vendor, a host ticker, and a counter saved in per-instance
storage.

## What it uses

- Async `createInstance(container, ctx)` returning `PluginInstance`; direct DOM
  rendering, a bundled `src/index.css` stylesheet, and the shared `mndw-button`
  element.
- `ctx.instanceId`, `ctx.device.info.deviceName`, and `ctx.device.info.vendor`.
- `ctx.storage.instance.get` and `set` for the saved counter and its translated
  restored and saved notice.
- `ctx.timers.createTicker()` with `tick$` and `start(1000)`.
- `bindLocale` to re-render strings when the host locale changes.
- A page manifest (`"type": "page"`, `"route": "/demo"`).

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/demo-page
pnpm --filter @mndw/example-demo-page test
```

Open `/demo` in the development host. No router or backend is needed. The page
packages like any other plugin; the CLI reference below covers `validate`,
`pack`, and `zip`.

## Read next

- [Plugin anatomy](../../../docs/plugin-author/guides/plugin-anatomy.md)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [Manifest guide](../../../docs/plugin-author/guides/manifest.md)
- [CLI commands](../../../docs/plugin-author/reference/cli.md)
- [All examples](../README.md)
