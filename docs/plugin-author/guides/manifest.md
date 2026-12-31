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
  "description": "A sample widget that calls the device backend.",
  "entry": "index.js",
  "size": { "w": 4, "h": 3, "minW": 2, "minH": 2 }
}
```

`description` is optional plain text from 1 to 160 characters, written in the manifest's default language.
When the manifest declares catalogs, `manifest.label`, `manifest.description` and `manifest.removalNote` are
reserved catalog keys for their localized versions. The manifest values remain fallbacks when a catalog has not
loaded or omits any of these keys. The optional [`icon`](#icon) names an SVG file that the host draws before the plugin's
name.

The `entry` points to the packaged module. For source development, the CLI resolves the source entry
from the plugin package (normally `src/index.ts`) and emits the manifest entry during packing. Page `route` is a
single segment; `/`, `/login`, `/packages`, `/packages/services`, and `/settings` are reserved host routes and are
rejected by SDK validation and host routing.

## Icon

`icon` is optional. It is a relative path to an SVG file in the plugin, and the host draws it before the plugin's name in
the sidebar, in the **Add widget** list and in the menu editor. A widget and a page both accept it. Without `icon`, the
host draws nothing and keeps the place of the icon empty, so the names of all plugins start at the same place.

```json
{
  "manifestVersion": 1,
  "name": "hello-widget",
  "version": "0.1.0",
  "type": "widget",
  "label": "Hello Widget",
  "icon": "assets/icon.svg",
  "entry": "index.js",
  "size": { "w": 4, "h": 3 }
}
```

The path follows the rules of `entry`: no absolute path, `..`, backslash or empty segment. It must end with `.svg` and
must not point into `backend/`. `mndw pack` and `mndw zip` copy the file to the same path in the package, so the file
may sit anywhere in the plugin folder, for example `assets/icon.svg`, with two exceptions: no name that starts with a
dot (`mndw zip` leaves those out, so the archive would have no icon) and nothing in `dist/` (`mndw pack` replaces that
folder with the build).

The host draws the icon as a mask, in the color of the text around it. Only the shape counts: `fill` and `stroke`
colors in the file are ignored, so the icon follows the light and dark themes and the high-contrast mode. Draw it as a
single-color glyph on a square canvas, for example `viewBox="0 0 24 24"`. A complete file that is accepted:

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
  stroke-linecap="round" stroke-linejoin="round">
  <circle cx="12" cy="12" r="9" />
  <path d="M12 7v5l3 2" />
</svg>
```

An icon file must follow these rules. mndwd runs the same check when it installs or updates a plugin and refuses an
archive whose icon breaks one:

- At most 8192 bytes of UTF-8 text, at most 32 levels of nesting and at most 512 elements.
- A root `<svg>` element in the `http://www.w3.org/2000/svg` namespace with a `viewBox` of four numbers and a
  positive width and height.
- Only paths and shapes: `g`, `defs`, `path`, `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `clipPath`,
  `mask`, `linearGradient`, `radialGradient`, `stop`, `title` and `desc`. No `style`, `script`, `use`, `image`,
  `foreignObject` or `text` (convert text to outlines).
- Only these attributes, besides `xmlns`: `id`, `viewBox`, `version`, `width`, `height`, `preserveAspectRatio`, `d`,
  `x`, `y`, `x1`, `x2`, `y1`, `y2`, `cx`, `cy`, `r`, `rx`, `ry`, `fx`, `fy`, `points`, `transform`, `fill`, `fill-rule`,
  `fill-opacity`, `stroke`, `stroke-width`, `stroke-linecap`, `stroke-linejoin`, `stroke-miterlimit`,
  `stroke-dasharray`, `stroke-dashoffset`, `stroke-opacity`, `opacity`, `offset`, `stop-color`, `stop-opacity`,
  `gradientUnits`, `gradientTransform`, `spreadMethod`, `clipPathUnits`, `maskUnits`, `maskContentUnits`, `clip-path`,
  `clip-rule`, `mask` and `href` (its value must start with `#`). Any other attribute is refused. Editors often add
  these: `style`, `class`, `data-name`, `role`, `aria-label`, `focusable`, `filter`, `enable-background`, attributes of
  other namespaces such as `inkscape:` and `sodipodi:`, and event attributes such as `onclick`.
- No DOCTYPE, no comment or CDATA inside `title` or `desc`, and no processing instruction other than an
  `<?xml version="1.0"?>` line at the start.
- References stay inside the file: `url(#id)` is fine; a link to another file, `javascript:`, `@import` and `var()` are
  not.

If your editor adds what the list refuses, export the file this way, then run `mndw validate`:

- **Figma:** export the layer as SVG, without effects (shadows, blur) and without an alpha mask.
- **Inkscape:** Save As, "Plain SVG". Then replace each `style` attribute by plain attributes, for example
  `style="fill:none;stroke:#000000"` by `fill="none" stroke="#000000"`.
- **Illustrator:** Export As, SVG, with "Presentation Attributes" as the styling. Then remove the `data-name`
  attributes.

`mndw validate`, `mndw pack` and `mndw zip` stop with a sentence that names the file and says what to change when
the file is missing or breaks a rule. When `mndw dev` starts it prints the same sentence as a warning and keeps
running; the host then draws no icon.

The host asks for the file once for each plugin version. In `mndw dev`, reload the page to see a changed icon file.

mndw 0.8 and older refuse a manifest with `icon` (`icon was removed in 0.3`), and the plugin repository marks such a
version as needing a newer mndw. Use `icon` with mndw 0.9 or newer: raise `@mndw/sdk` to `^0.9.0` first. `mndw validate`
and `mndw pack` warn when the project still builds with an older SDK, and `mndw repo entry` refuses an archive built
that way.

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
through `ctx.events`; persistent RCI capabilities can be granted for the **Background device access** setting.

`mws-controller` is a device condition, never granted, and only a plugin with a `service` backend may declare it
(validation rejects it otherwise). That backend starts, and the dashboard loads the plugin, only on a device whose
firmware has the MWS component. An older mndw rejects the manifest with "unknown capability".

These declarations do not sandbox plugin code. A plugin page runs inside the dashboard and can call the device API; when
present, a plugin backend runs on the device as root. Install plugins only from authors you trust.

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
[C and C++ backend](/guides/cpp-backend); the command is a native program built for the device.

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
prints a warning, so a plugin written for a later release can be published. On a device whose `mndwd` does not serve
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
