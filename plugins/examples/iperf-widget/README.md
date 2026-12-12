# iperf-widget

A Svelte 5 speed-test widget. It runs an iperf3 download and upload test
through a Go service backend, streams progress over a WebSocket, and keeps
settings and the last ten results in plugin storage.

## What it uses

- `ctx.backend.socket('test')` with a JSON message protocol for start, stop,
  phase, ping samples, interval speeds, results, and errors.
- A Go service backend (`"kind": "service"`, `"protocolVersion": 1`) that
  declares the `iperf3` Entware package and wraps the command.
- `ctx.overlay.open({kind: 'modal', mount, ...})` and `layer.setCleanup` for
  the settings and history dialogs.
- `ctx.storage.instance` for `settings` and `history`, plus `ctx.setTileTitle`.
- `createTranslator` from `@mndw/sdk/svelte` and `WidgetPluginContext`.
- Shared `mndw-*` controls with local gauge and chart components. A
  `ResizeObserver` selects the full, medium, or line layout.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/iperf-widget
pnpm --filter @mndw/example-iperf-widget test
```

`mndw dev` builds the Go backend before it starts the daemon. A device needs
the `iperf3` package declared by the manifest; without it the widget reports
`iperf-missing`. The test runs in the backend process, so router-side results
need the plugin installed on the router.

## Read next

- [Service backend (Go)](https://eralde.github.io/mndw/guides/service-backend)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [Styling and UI](../../../docs/plugin-author/guides/styling-and-ui.md)
- [All examples](../README.md)
