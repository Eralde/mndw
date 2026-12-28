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
now lives on the device, so a call that always worked, `get`, can fail.

Upgrade one version at a time and follow these guides in order: skipping a version may not work.

The breaking changes are:

- [Update the package ranges](#update-package-ranges).
- [Handle a failed `get`, and expect one value for everyone](#storage-shared-is-on-the-device).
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

Then reinstall and rebuild. The package versioning guide explains how 0.x package ranges work.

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

Upload the new archive. An archive that was packed with an older CLI keeps failing on mndw 0.9, so a plugin you
published before 0.9 needs a new release. The Angular code that your own plugin writes needs no
change, and neither does a plugin that bundles no Angular library: the plugin's own code is compiled already.

Remove `import '@angular/compiler';` from the entry file (`src/index.ts` in a plugin made by `mndw create`) and pack
again: the plugin then no longer makes the browser download the compiler, about 145 KB compressed. The import does no
harm if you leave it in: the plugin works, but the browser downloads the compiler. Keep the import in your Angular
tests: they compile components while they run.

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
