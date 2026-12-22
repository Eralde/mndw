# hello-widget

The smallest complete plugin: a Svelte 5 widget with a button that calls a
shell `exec` backend and shows the greeting or an actionable backend error.

## What it uses

- `createInstance(container, ctx)` with `PluginContext` and `PluginInstance`,
  plus Svelte `mount` and `unmount`.
- `ctx.backend.call('hello', {as: 'json', signal: ctx.signal})` and
  `BackendError` codes for approval, disabled, and unavailable backends.
- `createTranslator` from `@mndw/sdk/svelte`, `bindLocale`, and
  `ctx.tile.setTitle`.
- The shared `mndw-button` element and `--mndw-*` design tokens.
- A POSIX `backend/main.sh` CGI route declared as `kind: "exec"`.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/hello-widget
pnpm --filter @mndw/example-hello-widget test
```

`mndw dev` starts the backend in the local daemon and uses a stub device, so no
router is needed. To validate or package it, run
`pnpm --filter @mndw/cli exec mndw validate ../../plugins/examples/hello-widget`
or use `pack` in place of `validate`.

## Read next

- [Build the Hello widget](../../../docs/plugin-author/tutorials/hello-widget.md)
- [Shell backends](../../../docs/plugin-author/guides/shell-backend.md)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [All examples](../README.md)
