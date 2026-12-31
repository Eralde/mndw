---
prev:
  text: 'Upgrading 0.7 → 0.8'
  link: /guides/upgrading-to-0-8
next: false
---

# Upgrading to 0.9

Version 0.9 adds a content security policy: the browser now refuses to run script code that does not come from mndw
itself. A plugin that uses `eval`, loads a script from another site or sets an `onclick="…"` attribute stops working.
An Angular plugin that bundles an Angular library other than the shared ones must be packed again. `ctx.storage.shared`
now lives on the device, so a call that always worked, `get`, can fail. The shared package `@rci-tools/interfaces` goes
from 0.2 to 0.3, which renames many members: a plugin that reads interfaces must be changed and built again.

Upgrade one version at a time and follow these guides in order: skipping a version may not work.

The breaking changes are:

- [Update the package ranges](#update-package-ranges).
- [Update event readers](#event-readers).
- [Handle a failed `get`, and expect one value for everyone](#storage-shared-is-on-the-device).
- [Rename what you use from `@rci-tools/interfaces`](#rci-tools-interfaces-0-3).
- [Pack an Angular plugin again](#pack-an-angular-plugin-again).
- [Remove code that the policy blocks](#remove-code-that-the-policy-blocks).

## Update package ranges

Change `@mndw/sdk`, `@mndw/ui` and `@mndw/cli` to `^0.9.0`, together with the UI adapter you use:

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.8.0",
    "@mndw/ui": "^0.8.0"
  },
  "devDependencies": {
    "@mndw/cli": "^0.8.0"
  }
}
```

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.9.0",
    "@mndw/ui": "^0.9.0"
  },
  "devDependencies": {
    "@mndw/cli": "^0.9.0"
  }
}
```

If your plugin uses `@rci-tools/interfaces`, change its range from `^0.2.0` to `^0.3.0` as well.

Then reinstall and rebuild. The package versioning guide explains how 0.x package ranges work.

## Event readers

The event payloads and sources are stricter in 0.9. Change code that reads the old fields or treats `plugin.installed`
as a list of installed plugins:

| Before | In 0.9 |
| --- | --- |
| `daemon.started.payload.uptime_ms` | Removed. Use optional `device_uptime_ms` for device uptime. |
| No reboot marker | Optional `device_rebooted`; absent when mndwd cannot know, including the first start it records. |
| `plugin.installed` repeated when mndwd starts | Published for an install or update only. An update carries `previous_version`. It is not a startup inventory. |
| `plugin.stopped.payload.reason` accepts any string | Closed values: `reconciled`, `removed`, `disabled`, `restarted`, `updated`, `shutdown`, `failed`. A `failed` event also has `error`, what ended the last try. |
| `wan.*` or `net.ip_changed` with `source: "log"` | These topics use `source: "hook"`. |
| `mws.extender_*` with `source: "log"` | Extender events use `source: "internal"`. |
| `wan.connected.mask` / `gateway`, `wan.disconnected.interface`, `net.dhcp_lease.hostname`, `usb.attached.model` / `vendor`, `fs.mounted.fs_type`, and `fs.*.label` required | These fields are optional because firmware can omit them. Guard each field before reading it; TypeScript consumers must update code that assumed a string was always present. |
| `net.dns_changed` and `firmware.available` | Removed topics. Stop selecting or handling them; `events:net` remains a valid root capability. |
| `button.pressed.gesture` fallback was `press` | The hook now falls back to `click`; handle `click`, `double-click`, and `hold`. |
| `usb.attached` / `usb.detached` included every USB device | These topics now report block devices only. |
| `auth.login` included method `none` | Sessions with method `none` are omitted. |

Both device fields on `daemon.started` are optional. `device_rebooted` is omitted if this is the first recorded start, the
stored boot ID cannot be read or written, or the system has no boot ID. Check it before treating a start as a device
restart. `device_uptime_ms` is also omitted when the device uptime clock is unavailable.

`wan.connected` and `wan.disconnected` may include an optional `label`: the device description for the connection. It is
absent when background RCI access is unavailable, the interface name has no known mapping, or the description is empty.
After a connection is renamed, one event may still carry its previous label while mndw refreshes the interface table.
`mws.extender_connected.rebooted` is present only when mndw can confirm that the extender rebooted.

`plugin.installed` reports a change. Subscribe for live install and update changes; do not use it to reconstruct the
installed-plugin list on startup. A daemon start does not replay those changes. For event subscription replay and
resynchronization behavior, see [frontend lifecycle](/guides/frontend-lifecycle#context-streams).

## `@rci-tools/interfaces` 0.3 {#rci-tools-interfaces-0-3}

mndw 0.9 provides `@rci-tools/interfaces` 0.3.0 and `@mndw/sdk` asks for `^0.3.0`. For a 0.x package the second number
is the breaking one, so this is a major change. The package keeps no old names. A plugin that was built with SDK 0.8
still loads, because the host only warns when the versions differ (see below), and fails at the first old name it calls.
A plugin that imports `MAC_ADDRESS_MODE` does not load: that name is gone.

The package has the whole table of changed names, with what each one does now: see
[Upgrading from 0.2.x to 0.3.0](https://github.com/Eralde/rci-tools/tree/master/packages/interfaces#upgrading-from-02x-to-030)
in its README. The ones a plugin most likely uses:

| Before | After |
| --- | --- |
| `entity.status.link`, `entity.status.up` | `entity.isLinkUp()`, `entity.isUp()` |
| `entity.getUptime()`, `getGroup()`, `getIndex()` | `getCurrentUptime()`, `getCurrentGroup()`, `entity.index` |
| `port.link`, `port.medium`, `port.sfp` | `port.getCurrentLink()`, `getCurrentMedium()`, `getCurrentSfp()` |
| `port.getLabel()`, `port.getSwitchId()` | `port.label`, `port.switchId` |
| `station.getBand()`, `wifi.band()` | `band` (a property) |
| `mobile.getSimState()` | `mobile.getCurrentSimState()` |
| `getPriority()` | `getCurrentPriority()` |
| `field.getScalarList()`, `field.setScalarList(list)` | `field.getAll()`, `field.setAll(list)` |
| `port.isCablePlugged()` | `port.isLinkUp()` |
| `mac.readConfig()` | `mac.address.readConfig()` |
| `RuntimeInput` (type) | `DeviceProfile` |

What changes without a compile error in plain JavaScript, or where a type hides it:

- **A missing live value is `null`.** The `getCurrent…` methods returned `''`, `0` or `-1` when the reply had no value;
  they return `null` now. Code that calls `.toLowerCase()` or compares with `''` must handle `null`. A missing list is
  `[]`.
- **WireGuard has its own class.** An interface of type `Wireguard` is a `WireguardEntity` and no longer a
  `CommonEntity`, so `entity instanceof CommonEntity` is `false` for it. Its status can be `NO_HANDSHAKE` (no peer is
  online) where it was `UNKNOWN`: a `Record<EntityStatus, string>` of yours needs that key, and so does a
  `Record<DeviceInterfaceType, string>` for the type `Wireguard`.
- **`writeConfig()` takes the whole setting.** A setting made of several members has `patchConfig()` for a change of
  some of them.
- **Ports in IPTV and VoIP lists.** `isWanPort()` is `false` for a port that carries only IPTV or VoIP; it was `true`.

Plugins that were built for 0.8 and stay unchanged get a warning, not a block. The plugin's row in
**Settings → Plugins** says "Built for @rci-tools/interfaces @0.2 (this dashboard provides @0.3). The plugin still
loads, but may not work.", and the browser console has a line. The warning appears for every plugin built with the 0.8
CLI, also for one that never imports the package, because the 0.8 `mndw pack` wrote all host-provided packages into
`mndw.lock.json`; the 0.9 one writes only those the plugin imports. Pack the plugin again with the 0.9 CLI to clear the
warning; if it uses `@rci-tools/interfaces`, make the renames first.

## `storage.shared` is on the device

Until 0.9, `ctx.storage.shared` lived in each browser's `localStorage`. Now it lives on the device: one set of keys and
values per plugin, the same in every browser and for everyone who signs in. The calls are the same, and a plugin built
with SDK 0.8 keeps working. What changes:

**`get` can fail now.** It rejects with a `PluginStorageError` (`UNAVAILABLE`) when the device does not answer. Before,
it always answered. A plugin that awaits `get` in `createInstance` without a `catch` fails to start while the
device does not answer. The likelier mistake is to catch the error, use the defaults, and later save the whole settings
object: that writes the defaults over everyone's settings. Do not save after a failed read, and read again right
before every write (see [where plugin data lives](/guides/frontend-lifecycle#where-plugin-data-lives)).

**Open mndw first in the browser that holds your settings.** After the update, the first browser that opens mndw
copies its saved values to the device, even when it holds none. Every other browser then reads from the device, and its
own old values stay in that browser, unused. Tell the people who use your plugin to do this once. If the device has no
free space at that moment, the copy does not happen and plugins cannot read their settings until there is some; the
values stay in the browser, and the next visit tries again.

**Save when the person changes something, not in `unmount`.** At sign-out mndw ends the login's storage before it
unmounts the plugins, so a `set` in `unmount` is dropped without an error. Before 0.9 such a save worked.

The rest:

- **One value for everyone.** A choice that belongs to one browser, such as visible columns or "do not ask again", goes
  to `ctx.storage.instance`. On a page it is one set for that browser. A plugin that moves such a value can copy
  the old one from `localStorage` once (`mndw:plugin:<name>:shared:<key>`) when `instance` has nothing yet.
- **Limits.** 64 KiB and 256 keys for one plugin, 128 bytes for a key, 1 MiB for all plugins. A call over a limit
  rejects with `QUOTA` or `INVALID`. A plugin that held more than 64 KiB in a browser is not copied: it starts empty.
  The copy also stops when all plugins together would pass 1 MiB: the plugins after that point, in name order, are not
  copied either. mndw shows a warning that names the plugins it left out; their values stay in that browser, unused.
- **Broken text.** A lone surrogate worked in `localStorage`; now it is refused with `INVALID`.
- **Space.** Data that a person kept when deleting a plugin counts toward the 1 MiB. When the device is full, a write
  that makes a plugin's data bigger rejects with `DEVICE_FULL`; reading and deleting still work. To free kept data,
  install the plugin again and delete it with its data.
- **No secrets.** Everyone who signs in, and every plugin on the page, can read the values.
- **Tests.** `createTestPluginContext` now limits `storage.shared` like the device, so a test that stores more than
  64 KiB fails as it would on the device. `storage.instance` has no limits. `createTestPluginStorage` in
  `@mndw/sdk/testing` makes a storage with values and limits of your choice; see
  [where plugin data lives](/guides/frontend-lifecycle#where-plugin-data-lives).
- **`mndw dev`.** `--fresh` clears the shared data in `.dev-data`, but not the old values that the browser still holds;
  the browser copies them again at the next start. Clear the site data of the address as well.

The errors, with their codes, are listed in the [frontend lifecycle guide](/guides/frontend-lifecycle#where-plugin-data-lives).

## Pack an Angular plugin again

Pack an Angular plugin again with the 0.9 CLI if it bundles `@angular/forms`, `@mndw/ui-angular` or another Angular
library.

Angular's npm packages are only partly compiled. Until 0.9, `mndw pack` left them that way, and the browser finished
the work when the plugin loaded, by building functions from strings. The new policy refuses that, so such a plugin
fails to load. The 0.9 CLI finishes the compilation at build time:

```sh
npx mndw zip my-plugin
```

Install the new archive. An archive that was packed with an older CLI keeps failing on mndw 0.9, so a plugin you
published before 0.9 needs a new release. The Angular code that your own plugin writes needs no
change, and neither does a plugin that bundles no Angular library: the plugin's own code is compiled already.

Remove `import '@angular/compiler';` from the entry file (`src/index.ts` in a plugin made by `mndw create`) and pack
again: the plugin then no longer makes the browser download the compiler, about 145 KB compressed. The import does no
harm if you leave it in: the plugin works, but the browser downloads the compiler. Keep the import in your Angular
tests: they compile components while they run.

## Shared package entries and workers {#shared-package-entries-and-workers}

The 0.9 CLI stops with an error when a plugin statically imports an entry of a shared package that the host does not
provide, such as `rxjs/ajax`, `@angular/common/http` or `@mndw/ui/styles.css`. The host import map has exact package
names only, so such a plugin never loaded. The error names the entries the host provides for that package. Replace the
import with one of them or remove it; the host already loads `@mndw/ui/styles.css`. This is not a breaking change for a
plugin that loaded before. `mndw dev` does not check this: it replaces only the exact shared names, so Vite serves
`rxjs/ajax` from `node_modules` and the plugin works until it is packed. The
[validation and packaging guide](/guides/validation-and-packaging#shared-dependencies-and-d3) lists the shared entries.

A worker does not receive the page's import map. Repack a plugin with a worker that imports a shared package using the
0.9 CLI: it now bundles the shared packages into the worker file instead of leaving imports the worker cannot load.
`@mndw/ui` in a worker needs the page, so it does not work there.

## Remove code that the policy blocks

These stop working in 0.9:

- `eval(…)`, `new Function(…)` and `setTimeout('code', …)`, in the plugin or in a package it bundles;
- a script from another site, as `import 'https://…'` or a `<script src="https://…">`;
- inline event handlers (`onclick="…"`) and `javascript:` addresses;
- an inline `<script>` that the plugin adds.

`mndw validate`, `mndw pack` and `mndw zip` find only three things: `eval(…)`, `new Function(…)` and an `import` from an
`http://` or `https://` address, in the plugin or in a package it bundles. They do not find `setTimeout('code', …)`, a
`<script src="https://…">`, inline handlers or an inline `<script>`, so a clean run does not prove the plugin is free
of them. The warning names the file or the package and never fails the command. The [content security policy guide](/guides/content-security-policy) has the full list, what
is only reported and not blocked, and a replacement for each case. The usual ones:

| Before | After |
| --- | --- |
| `d3.csvParse(text)` | `d3.csvParseRows(text)`, then name the columns yourself. |
| `button.setAttribute('onclick', 'run()')` | `button.addEventListener('click', run)` |
| `import 'https://cdn.example.com/lib.js'` | Install the package from npm and import it; `mndw pack` bundles it. |

A plugin that runs such code while it loads shows "This plugin runs code that mndw blocks for security. Update the
plugin or contact its author." in its tile or page. In other cases, such as an inline handler or a later `eval`, the
plugin only misbehaves: look in the browser console or in the diagnostics file.

## History for plugins {#history-for-plugins}

Version 0.9 also lets a plugin keep a history of numbers and events on the device. Nothing changes for a plugin that
does not use it. A plugin that already keeps its own records in `storage` can move to history if the records are
numbers over time; see [History](/guides/history#when-to-use-it) for when that is better.

## Events for Lua backends {#events-for-lua-backends}

Version 0.9 also lets a Lua backend read the events of mndw with `mndw.events`. Nothing changes for a backend that does
not use it. It needs `"events": 1` in `hostServices` and an `events:` capability; see
[Events](/guides/lua-backend#events). A plugin that lists `"events": 1` needs mndw 0.9: an older mndw does not start
it. `mndw.events == nil` does not tell old from new. It only means that the manifest does not list the service.

## When a plugin breaks

If a plugin you need breaks after the upgrade and its author has no new version yet, add this line to
`/opt/etc/mndw.conf` on the device:

```sh
MNDW_CSP=report
```

Then restart mndw:

```sh
/opt/etc/init.d/S70mndwd restart
```

With `report`, the browser blocks no script. It only reports what it would have blocked, to the console and to the
diagnostics file, so the plugin works as before and you can show the author what has to change. Use `report`, not
`off`:

- `report` keeps the protection against other sites showing mndw inside a frame. `off` removes every header that mndw
  adds, so any site can then put the dashboard in a frame and draw over it.
- With `off`, the list of violations in the diagnostics file stays empty (the file still has its other sections), and
  you lose the list of what needs fixing.

`off` is for one case: you show mndw inside another dashboard on purpose. The setting is read when mndw starts, and
mndw writes a line to its log at start when the mode is not the default. Remove the line from `/opt/etc/mndw.conf` and
restart when the plugin is fixed. The [install guide](/install#browser-script-blocking) has the same steps for the
device owner.

The dashboard needs Chrome or Edge 97, Firefox 108 or Safari 16.4. On an older browser, update the browser: older Chrome
and Edge, Firefox before 108 and Safari before 16.4 cannot start the dashboard in any mode. `report` helps only with
Chrome or Edge 89 to 96, which start it but refuse the login while scripts are blocked.

## Events for C, C++ and Nim backends

Version 0.9 lets a C, C++ or Nim backend read mndw events. Nothing changes for a backend that does not use this
service. It needs `"events": 1` in `hostServices` and an `events:` capability. An older mndw does not start a plugin
that lists the service. The same service lets these backends send notices without an `events:` capability or
subscription. See the [C, C++ and Nim reference](/reference/host-api#notices).

## Events for Go services

Every backend that is a service gets an event socket in `MNDW_EVENTS_SOCKET`. A Go service reads events there with an
`events:` capability, and sends notices without one. Nothing changes for a service that does not use the socket. See
[Events](/guides/service-backend#events) in the Go service guide.

## A class for fields under a control

Version 0.9 also adds the CSS class `.mndw-subfields`, which mndw uses for fields that belong to the switch or checkbox
above them. Nothing changes for a plugin that does not use it; see [CSS classes](/ui/css-classes#fields-under-a-control).

## A switch at the end of its row on a phone

Version 0.9 adds `layout="responsive"` to `<mndw-switch>`, and the class `.mndw-switch-note` for the text under it. On
a screen of 480 px or less the text then stands first and the switch at the end of the row, as on iOS and Android; on
a wider screen nothing changes. It is off by default, so a plugin that does not use it looks as before. See
[Responsive rows](/ui/switch#responsive-rows).
