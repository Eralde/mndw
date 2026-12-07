# backend-echo

A vanilla TypeScript widget that sends GET and POST requests to a POSIX shell
CGI backend and prints the reflected method, query, content type, and body.

## What it uses

- `createInstance(container, ctx)` and direct DOM construction; no framework.
- `ctx.backend.fetch('echoGet' | 'echoPost', {query, body})` for raw responses,
  `response.status`, and the `X-Mndw-Echo` header.
- `BackendNotApproved` and `BackendDisabled` to render pending and disabled
  states; other failures show an alert.
- `bindLocale` and `PluginI18n.t()` for every visible string.
- Shared `mndw-input` and `mndw-button` elements and `mndw-alert` classes.
- `backend/echo.cgi`, a CGI reflector with JSON escaping and `?status=NNN`.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/backend-echo
pnpm --filter @mndw/example-backend-echo test
```

Enter a status such as `404`, then use GET or POST. A backend plugin needs
approval on a real device; `mndw dev` runs it in the local daemon. Validate it
with
`pnpm --filter @mndw/cli exec mndw validate ../../plugins/examples/backend-echo`.

## Read next

- [Shell backends](../../../docs/plugin-author/guides/shell-backend.md)
- [Manifest guide](../../../docs/plugin-author/guides/manifest.md)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [All examples](../README.md)
