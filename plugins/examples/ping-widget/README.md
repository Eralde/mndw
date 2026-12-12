# ping-widget

A Svelte 5 widget that monitors ping statistics for hosts you add, with rename
and remove actions plus a configurable poll interval. A Go service backend runs
the pings and keeps the samples on the router.

## What it uses

- `ctx.backend.call('stats' | 'hosts' | 'hostsUpdate', {as: 'json', ...})`
  through helpers in `src/services/ping.ts`. Each success response uses the
  backend's `{success: true, data: [...]}` envelope. The manifest also declares
  `controlGet` and `controlSet` backend routes.
- `ctx.timers.createRefreshLoop({load, intervalMs, onSuccess, onError})` for
  polling; `setIntervalMs` applies the selected poll interval.
- `ctx.setTileTitle` and `createTranslator` from `@mndw/sdk/svelte`.
- Shared `mndw-field`, `mndw-input`, and `mndw-button` elements; the table uses
  `mndw-alert` classes for status messages.
- A Go service backend (`"kind": "service"`) that persists hosts and samples as
  JSON and serves the HTTP routes.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/ping-widget
pnpm --filter @mndw/example-ping-widget test
```

`mndw dev` builds the Go backend before it starts the daemon. Backend tests run
from `backend/` with `GOWORK=off go test ./...`.

## Read next

- [Service backend (Go)](https://eralde.github.io/mndw/guides/service-backend)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [Shell backends](../../../docs/plugin-author/guides/shell-backend.md)
- [All examples](../README.md)
