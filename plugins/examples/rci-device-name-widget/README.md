# rci-device-name-widget

A Svelte 5 widget that edits the router's description through RCI, validates
it, writes it, and reads it back before reporting success.

## What it uses

- `ctx.device.rci.queue({path, data})` with Observables for `show.version` and
  `system.description`; every write is confirmed by a new read.
- `PluginRciManager`, `PluginToasts`, and `OverlayService` from `@mndw/sdk`.
- `ctx.overlay.confirm()` before restoring the original value and
  `ctx.toast.success()` after a confirmed save.
- `createTranslator` from `@mndw/sdk/svelte` with a `$translator` store;
  `bindLocale` sets the tile title.
- RxJS `exhaustMap`, `switchMap`, `defer`, `catchError`, and `finalize` to
  serialize loads and saves and to release work on destroy.
- `validateDescription` in `src/device-description.ts`: non-empty, at most 64
  characters.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/rci-device-name-widget --addr <router>
pnpm --filter @mndw/example-rci-device-name-widget test
```

The tests use a fake RCI manager. Without `--addr`, `mndw dev` uses stub RCI
responses, so device writes need a reachable router. The widget has no backend.

## Read next

- [Build a device-name widget](../../../docs/plugin-author/tutorials/rci-device-name-widget.md)
- [RCI API](../../../docs/plugin-author/guides/rci-api.md)
- [RxJS for plugin authors](../../../docs/plugin-author/guides/rxjs.md)
- [All examples](../README.md)
