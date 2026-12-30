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
any string, and page `size` and widget `route` values are discarded. A page that wants a dashboard tile declares it in
the `widget` block, [described below](#a-page-with-a-dashboard-tile), never in a top-level `size`. See the shared valid
and invalid examples in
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
When the manifest declares catalogs, `manifest.label`, `manifest.description` and `manifest.removalNote` are
reserved catalog keys for their localized versions. The manifest values remain fallbacks when a catalog has not
loaded or omits any of these keys. The manifest no longer accepts an `icon` field.

The `entry` points to the packaged module. For source development, the CLI resolves the source entry
from the plugin package (normally `src/index.ts`) and emits the manifest entry during packing. Page `route` is a
single segment; `/`, `/login`, `/packages`, `/packages/services`, and `/settings` are reserved host routes and are
rejected by SDK validation and host routing.

## Removal note

`removalNote` is optional plain text from 1 to 400 characters, written in the manifest's default language. mndw
shows it in the delete confirmation, under "From the plugin:", so the author can tell the user what to do with
device settings the plugin changed. It is always shown as plain text: markup and links are not rendered. The limit
keeps this short delete hint readable and the plugin list small; put longer instructions on the plugin's own page. To
undo the settings instead of describing them, declare a [removal script](/guides/removal-script).

```json
{
  "manifestVersion": 1,
  "name": "wireguard-tools",
  "version": "0.1.0",
  "type": "widget",
  "label": "WireGuard tools",
  "removalNote": "This plugin created the WireGuard server \"Home VPN\". Delete it in Internet → Other connections.",
  "entry": "index.js",
  "size": { "w": 4, "h": 3 }
}
```

When the manifest declares catalogs, `manifest.removalNote` is the reserved catalog key for its translation. A
missing translation falls back to the default locale and then to the manifest text, as `description` does. mndw 0.8
and older refuse a manifest with `removalNote` as an unknown field. Use it with mndw 0.9 or newer.

## A page with a dashboard tile

A page plugin can also offer a tile on the dashboard. Add a `widget` block to a `type: "page"` manifest; the page keeps
its route and its sidebar item, and the dashboard's **Add widget** list offers the plugin as well:

```json
{
  "manifestVersion": 1,
  "name": "device-backup",
  "version": "0.1.0",
  "type": "page",
  "label": "Backup",
  "description": "Back up the device settings.",
  "route": "/backup",
  "widget": { "size": { "w": 3, "h": 2, "minW": 2, "minH": 2 } },
  "entry": "index.js"
}
```

The [device-backup](https://github.com/Eralde/mndw-examples/tree/master/plugins/device-backup) example in
mndw-examples is a page with such a tile.

The block follows these rules:

- It is optional and only a `page` manifest may have it. On a `type: "widget"` manifest `widget` is an unknown field,
  so validation fails with `manifest contains unknown field "widget"`.
- It has one field, `size`, with the same grid rules as a widget's `size`: `w` is at most 12 columns, `h` is a positive
  row count, and optional `minW`/`minH` cannot exceed `w`/`h`. A missing `size`, an unknown key inside `widget` and a
  size over the grid fail validation.
- A plugin has one `widget` block, so it offers one kind of tile. A page's top-level `size` is still discarded.
- **Add widget** shows the plugin's `label` and `description`; the tile may set its own title after it mounts with
  `ctx.tile.setTitle()`.
- A host that does not support page tiles refuses the manifest with `manifest contains unknown field "widget"`
  when you upload it and when you run `mndw validate`.

The plugin still exports one `createInstance`. The host calls it with `ctx.kind === 'widget'` for a tile and with
`ctx.kind === 'page'` for the page. Branch on `ctx.kind`; see the
[frontend lifecycle guide](/guides/frontend-lifecycle#one-plugin-two-surfaces).
The tile and the page share the plugin's backend and `storage.shared` (stored on the device); they keep separate
`storage.instance` data (stored in the browser).

A widget plugin that gets a page changes `type` to `page`, adds `route`, and moves `size` under `widget`. Tiles
users already placed stay on their dashboards. Adding or removing the `widget` block of an installed plugin goes through
the normal update review, and `mndw dev` asks for a restart instead of reloading when the block appears or disappears;
changing only its `size` reloads as usual.

## Page frame

A page normally has a host-owned frame: its header uses the localized manifest label as the page title, and the plugin
renders in the body below it. The optional `frame` field defaults to `true`:

```json
{
  "manifestVersion": 1,
  "name": "custom-layout-page",
  "version": "0.1.0",
  "type": "page",
  "label": "Custom layout",
  "route": "/custom-layout",
  "frame": false,
  "entry": "index.js"
}
```

With `"frame": false`, the host hides the visible header but keeps its `h1` available to screen readers. Use this when
your plugin draws its own full-page layout. The host still owns page focus and document title.
`context.page.setActions()` and `context.page.useHeaderSlot()` require the visible frame and throw when it is disabled.
See the [page header guide](/guides/page-header).

The `frame` field follows these rules:

- Only a `page` manifest may set `frame`. On a `type: "widget"` manifest, validation fails with
  `manifest contains unknown field "frame"`.
- mndw 0.7 and older refuse a manifest with `frame` as an unknown field. Use `frame` with mndw 0.8 or newer.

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
`service` backend instead declares one foreground `command`, a `protocolVersion` (the daemon speaks version 1), and
HTTP or WebSocket routes. Its optional `runtime` says who runs the command; the
[Runtime and host services](#runtime-and-host-services) section lists the values and the service entries a hosted
backend may declare. Both may set `access` to `session` or `public`; it defaults to `session`. Public HTTP
routes may only use `GET` or `HEAD`. A backend command runs with `PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin`:
a bare program name it runs is an Entware program, never a firmware one.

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
A body may be at most 1 MiB (1,048,576 bytes), and without the field it is limited by the daemon's
`--max-request-bytes` (1 MiB by default); a route can only lower that. A WebSocket message may be at most 4,194,240
bytes, which is 4 MiB less the 64 bytes a message costs. Without the field the limit is 64 KiB for a `native-guest` or
`embedded-lua` backend and 32 MiB for a `native-standalone` one. A value above a ceiling makes the manifest invalid;
the failure comes at validation, not when the backend starts. The daemon refuses a larger body with 413 before the
backend sees it, and a WebSocket that sends a larger message is closed with 1009 (by the plugin host, or by the
daemon for a standalone backend). The limits belong to the manifest: a backend's code does not set them.

```json
{"id": "upload", "transport": "http", "method": "POST", "path": "upload", "maxBodyBytes": 65536}
```

## Runtime and host services

A `service` backend's `runtime` says who runs its `command`:

| `runtime` | The command is | Where it runs |
| --- | --- | --- |
| [`native-standalone`](/guides/service-backend) | a program | in its own process |
| `native-guest` | a native program | in a host process of its own, which `mndwd` starts |
| `embedded-lua` | a Lua script | in a host process of its own, which `mndwd` starts |

When `runtime` is absent, it is `native-standalone`. An `exec` backend has no `runtime` field.

A hosted backend (`native-guest` or `embedded-lua`) can get its HTTP and WebSocket routes, timers, processes, storage,
RCI and history from the plugin host. Use `embedded-lua` for a [Lua backend](/guides/lua-backend); its command must be a `.lua`
file, and there is no build step. Use `native-guest` for a [Nim backend](/guides/nim-backend) or a
[C and C++ backend](/guides/cpp-backend); the command is a native program built for the router.

```json
{
  "backend": {
    "kind": "service",
    "protocolVersion": 1,
    "runtime": "embedded-lua",
    "hostServices": {"process": 1},
    "command": "backend/main.lua",
    "routes": [
      {"id": "state", "transport": "http", "method": "GET", "path": "state"}
    ]
  }
}
```

### Host services

`hostServices` declares the host services a hosted backend calls, and the lowest version of each that it needs:

```json
{"hostServices": {"process": 1, "storage": 1}}
```

Only `native-guest` and `embedded-lua` backends may set it. A `native-standalone` backend cannot: validation rejects
the manifest. An absent `runtime` means `native-standalone`, so a manifest that sets `hostServices` must also set
`runtime`.

`mndwd` serves these services:

| Name | Version | What the backend can do with it |
| --- | --- | --- |
| `core` | 1 | answer its HTTP routes and WebSocket messages, set timers, read diagnostics |
| `process` | 1 | start, capture, signal and stop programs, and read their output |
| `rci` | 1 | send RCI requests and list targets |
| `storage` | 1 | read, write, list and remove files in the plugin's storage |
| `history` | 1 | write samples and events, query declared series, and read status |

`core` version 1 is implied when you leave it out, so `hostServices: {}` or an absent `hostServices` means only
`core`. A service you do not list is not available: a call to it fails with `not_permitted`. Starting a program also
needs an `exec:` capability, as [Capabilities and trust](#capabilities-and-trust) says; `process: 1` alone does not
grant it.

History also needs a top-level `history.series` declaration; the [History guide](/guides/history) shows one with all
its keys and what each limit is. A service backend that is its own program (`native-standalone`) declares the same
`history.series` and has no `hostServices` entry for it: the daemon gives it a socket instead, see
[Service backend](/guides/service-backend#history). The [host API reference](../reference/host-api.md#history) has a
`mndw test-backend` check for Lua.

The number is the lowest version of the service the backend needs. This `mndwd` serves version 1 of each service above.
A manifest may name a service or a version that this `mndw` does not know: the manifest validates, and `mndw validate`
prints a warning, so a plugin written for a later release can be published. On a router whose `mndwd` does not serve
the service or serves an older version, the backend does not start. An HTTP route answers 503 with
`BACKEND_INCOMPATIBLE`, and the plugin's status lists what is missing.

## History

A plugin whose backend records numbers or events over time declares them in a top-level `history.series`: up to 16
series, each with an `id`, a `kind` (`gauge`, `counter` or `event`) and, for the numeric kinds, a `step` of `1m` or
`5m` and 1 to 8 `fields`. Only a service backend may declare history. The manifest is validated for the ids, field names,
units, event types and limits, and a manifest that breaks one is refused. [History](/guides/history#declare-the-series)
describes every key and has a complete example.

Changing a series layout in an update hides its earlier records. They stay until they are old or the limit needs the
space; if the old layout returns, they become readable again: [History](/guides/history#what-happens-at-an-update)
lists which change does which.

## Validate changes

Run the public CLI from the plugins project, passing the plugin folder:

```bash
npx mndw validate hello-widget
```

The CLI validates the manifest, source entry, and locale catalogs; `--strict` makes catalog parity
warnings fatal. Continue with the [validation and packaging guide](/guides/validation-and-packaging)
or compare the real [Hello widget manifest][hello-manifest].

[hello-manifest]: https://github.com/Eralde/mndw/blob/master/plugins/examples/hello-widget/manifest.json
