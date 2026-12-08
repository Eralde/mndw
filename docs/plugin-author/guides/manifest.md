# Plugin manifest

`manifest.json` identifies a plugin and describes the files and capabilities the host may load. The
SDK package includes `manifest.schema.json`; point editors to the installed copy so they validate
the same schema used by the CLI:

```json
{
  "$schema": "./node_modules/@mndw/sdk/manifest.schema.json"
}
```

Unknown manifest keys and unknown widget `size` keys fail validation with field-specific errors; `$schema` accepts
any string, and page `size` and widget `route` values are discarded. See the shared valid and invalid examples in
[`frontend/sdk/fixtures/manifests`](https://github.com/Eralde/mndw/tree/master/frontend/sdk/fixtures/manifests).

## Identity and entry

Every manifest uses `manifestVersion: 1`, a lowercase `name` containing letters, digits, and hyphens,
a non-empty version and label, a `type` (`widget` or `page`), and a safe relative `entry` path. Do not
use absolute paths, `..`, backslashes, or dot segments. A widget also declares grid size: `w` is at
most 12 columns, `h` is a positive row count, and optional `minW`/`minH` cannot exceed `w`/`h`.

```json
{
  "$schema": "./node_modules/@mndw/sdk/manifest.schema.json",
  "manifestVersion": 1,
  "name": "hello-widget",
  "version": "0.1.0",
  "type": "widget",
  "label": "Hello Widget",
  "description": "A sample widget that calls the router backend.",
  "entry": "index.js",
  "size": { "w": 4, "h": 3, "minW": 2, "minH": 2 }
}
```

`description` is optional plain text from 1 to 160 characters, written in the manifest's default language.
When the manifest declares catalogs, `manifest.label` and `manifest.description` are reserved catalog keys for
their localized versions. The manifest values remain fallbacks when a catalog has not loaded or omits either key.
The manifest no longer accepts an `icon` field.

The `entry` points to the packaged module. For source development, the CLI resolves the source entry
from the plugin package (normally `src/index.ts`) and emits the manifest entry during packing. Page `route` is a
single segment; `/`, `/login`, `/packages`, `/packages/services`, and `/settings` are reserved host routes and are
rejected by SDK validation and host routing.

## Capabilities and trust

`capabilities` describes the capabilities a plugin requests. Event capabilities control which topics are available
through `ctx.events`; persistent RCI capabilities can be granted for the **Background router access** setting.

`mws-controller` is a device condition, never granted, and only a plugin with a `service` backend may declare it
(validation rejects it otherwise). That backend starts, and the dashboard loads the plugin, only on a router whose
firmware has the MWS component. An older mndw rejects the manifest with "unknown capability".

These declarations do not sandbox plugin code. A plugin page runs inside the dashboard and can call the router API; when
present, a plugin backend runs on the router as root. Install plugins only from authors you trust.

## Backend routes

`backend` is optional. An `exec` backend defines request-scoped HTTP routes; each route has a unique
`id`, `transport: "http"`, a supported `method`, a safe relative `path`, and a `command` relative to
the plugin root. Every backend command must start with `backend/`, such as `backend/main.sh`. A
`service` backend instead declares one foreground `command`, a positive
`protocolVersion`, and HTTP or WebSocket routes. Both may set `access` to `session` or `public`; it
defaults to `session`. Public HTTP routes may only use `GET` or `HEAD`.

The daemon runs files under `backend/`; it does not serve that directory as browser assets.

```json
{
  "backend": {
    "kind": "exec",
    "routes": [
      {
        "id": "hello",
        "transport": "http",
        "method": "GET",
        "path": "hello",
        "command": "backend/main.sh"
      }
    ]
  }
}
```

The frontend calls the stable route id (`context.backend.call('hello', {as: 'json'})`), not a hard-coded daemon
URL. Route paths are canonical, relative, and cannot use the daemon-reserved `_mndw` namespace.
Route IDs and route tuples must be unique. An `exec` route always needs a command; a `service` route
does not, because the service owns its declared route table.

A route can bound the size of what a browser sends it. `maxBodyBytes` is for an HTTP route and `maxMessageBytes` for
a WebSocket route; both are positive integers, a field on the wrong transport is invalid, and neither is required.
A body may be at most 1 MiB, and without the field it is limited by the daemon's `--max-request-bytes` (1 MiB by
default); a route can only lower that. A WebSocket message may be at most 4,194,240 bytes. Without the field the limit
is 64 KiB for a `native-guest` or `embedded-lua` backend and 32 MiB for a `native-standalone` one. The daemon refuses a
larger body with 413 before the backend sees it, and a WebSocket that sends a larger message is closed with 1009 (by
the plugin host, or by the daemon for a standalone backend). The limits belong to the manifest: a backend's code does
not set them.

```json
{"id": "upload", "transport": "http", "method": "POST", "path": "upload", "maxBodyBytes": 65536}
```

## Validate changes

Run the public CLI from the plugins project, passing the plugin folder:

```bash
npx mndw validate hello-widget
```

The CLI validates the manifest, source entry, and locale catalogs; `--strict` makes catalog parity
warnings fatal. Continue with the [validation and packaging guide](/guides/validation-and-packaging)
or compare the real [Hello widget manifest](https://github.com/Eralde/mndw/blob/master/plugins/examples/hello-widget/manifest.json).
