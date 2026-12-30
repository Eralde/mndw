---
prev:
  text: 'Upgrading 0.4 → 0.5'
  link: /guides/upgrading-to-0-5
next:
  text: 'Upgrading 0.6 → 0.7'
  link: /guides/upgrading-to-0-7
---

# Upgrading to 0.6

Version 0.6 adds larger touch targets, [Nim startup and shutdown hooks](/guides/nim-backend), shutdown reasons for
backends, and linked-module licenses in [Go backend archives](/reference/cli#mndw-build-backend). It also changes
plugin updates and how the table and scroll areas contain their content.

Upgrade one version at a time and follow these guides in order: skipping a version may not work.

The breaking changes are:

- [Update the SDK and UI package ranges](#update-package-ranges).
- [Move table menu styles to the toolbar](#the-table-column-menu-has-a-toolbar).
- [Keep popovers outside scroll areas](#scroll-areas-contain-absolute-content).
- [Upload plugin updates through the normal flow](#upload-plugin-updates-through-the-normal-flow).
- [Respect the Lua timer limits](#respect-the-lua-timer-limits).
- [Remove the Nim process timeout constant](#remove-the-nim-process-timeout-constant).

The `mndw create` changes affect new starter projects only. Existing projects are not rewritten and need no migration
for those changes.

## Update package ranges

Change both packages to `^0.6.0`:

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.5.0",
    "@mndw/ui": "^0.5.0"
  }
}
```

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.6.0",
    "@mndw/ui": "^0.6.0"
  }
}
```

An installed plugin built for SDK 0.5 shows the **Built for another SDK version** badge in **Settings → Plugins** when
the host provides SDK 0.6. The version difference can show the badge even if the plugin uses no new APIs. The plugin
still loads, but may misbehave with this host. Rebuild it with the new ranges to remove the badge. A plugin that uses
an API added in 0.6 needs a 0.6 host. The [package versioning guide](/guides/project-setup#package-versioning)
explains how 0.x package ranges work.

## The table column menu has a toolbar

`<mndw-table>` moves the column menu button from the last header cell to a `toolbar` part above the scrolling
`viewport`. The `column-menu-trigger` part, its ARIA attributes, icon, and menu behavior stay the same. The table no
longer reserves a header or body cell for the button.

If your styles target the old header cell around the button, move its spacing or alignment rules to the `toolbar`
part. Styles that target `column-menu-trigger` directly keep working. Remove any layout assumptions that the button
has a dedicated last column. See the [`<mndw-table>` reference](/ui/table).

## Scroll areas contain absolute content

`<mndw-scroll-area>` and an element while `attachScrollbar` draws its bar are now containing blocks for absolutely
positioned content. Such content is positioned against the scroller, moves with its content, and stays clipped there.
It can no longer extend an ancestor such as a dashboard tile.

If a tooltip, menu, or popover must extend outside the scroller, make it `position: fixed` or open it in the host's
overlay layer. See the [`<mndw-scroll-area>` reference](/ui/scroll-area) and [overlay lifecycle guide](/guides/frontend-lifecycle#components-in-overlays).

## Upload plugin updates through the normal flow

Install the new ZIP with **Settings → Plugins → Add plugin → Install from file**. Installing a ZIP of an installed
plugin now stages an update under the same plugin identity; the installed version and backend keep running while the
candidate waits for confirmation. The `POST /api/mgmt/update` route is removed. If your own uploader calls it, use the
normal plugin upload and approval flow instead.

When the new version has a backend, the host asks for renewed approval if the update adds a capability, changes
backend settings, or changes backend files. Changes to other packaged files also require approval, except when both
versions use embedded Lua and neither requests an `exec:` capability. If the new version has no backend, only added
capabilities require renewed approval. Removing a capability alone does not. The approval screen lists the changes it
detected. When the update is applied, the backend receives shutdown reason `upgrade`, not `remove`; use `remove` for
uninstall cleanup and keep router objects on `upgrade`. See the [backend logs guide](/guides/backend-logs) for service
backends and the Lua and Nim backend guides for their shutdown hooks.

## Respect the Lua timer limits

`mndw.every` now needs a period of at least 100 ms. A plugin can have at most 64 active timers total across `after` and
`every`. Raise shorter repeating periods and cancel timers the plugin no longer needs. See the [Lua backend guide](/guides/lua-backend).

## Remove the Nim process timeout constant

`DefaultProcessTimeoutMs` is no longer in the Nim SDK; it was never used. Remove imports or references to it. Keep
using `ProcessSpec.timeoutMs` when a process needs a limit. With no positive `timeoutMs`, a process has no time limit.
See the [Nim backend guide](/guides/nim-backend).

## Check behavior changes

**Touch sizes.** On touch screens, `--mndw-control-h` is 2.75 rem, the small and large control heights are 2.5 rem and
3 rem, and `--mndw-target-min` is 2.75 rem. Segmented choices and checkbox and radio rows reach that target. Buttons,
switches, slider thumbs, and accordion chevrons get larger tap areas. Table rows grow only when they have a checkbox,
expand arrow, or drag handle; sortable headers, the column menu, and expand arrow get larger tap areas too. Add
`data-mndw-density="compact"` to a subtree to keep mouse-sized controls there, or `data-mndw-density="touch"` to
force touch sizes. Add `.mndw-touch-target` to one of your own controls to give it the same invisible tap area. See
[CSS classes](/ui/css-classes) and the [`<mndw-table>` reference](/ui/table).

**Tabs and segmented controls.** `<mndw-tabs>` scrolls its tab row sideways when it does not fit and keeps the
selected tab in view; it no longer widens its parent. `<mndw-segmented layout="grid">` fills the available width with
two equal columns, wraps labels, and does not widen its parent. Four choices make a 2×2 grid; `layout="row"` remains
the default. See [`<mndw-tabs>`](/ui/tabs) and [`<mndw-segmented>`](/ui/segmented).

**Overlays and drop zones.** Dialogs, drawers, and select panels become bottom sheets at 720 px and below. On touch
screens (`hover: none` and `pointer: coarse`), `<mndw-dropzone>` hides its hint and leaves it out of its accessible
name; the browse button stays. See the
[overlay lifecycle guide](/guides/frontend-lifecycle#components-in-overlays), [`<mndw-select>`](/ui/select), and
[`<mndw-dropzone>`](/ui/dropzone).

**Persistent RCI requests.** A service backend request on the persistent RCI socket can now take up to 60 seconds.
Raise the client's I/O timeout to at least 60 seconds to use the full limit. The `mndw.rci.request` call in Lua, Nim,
C, and C++ backends keeps its 30-second limit. See the [service backend](/guides/service-backend), [Lua backend](/guides/lua-backend),
[Nim backend](/guides/nim-backend), and [C++ backend](/guides/cpp-backend) guides.

**`mndw create` starters.** New projects get the backend button, call, and test only when created with `--backend`.
Generated package names use `mndw-plugin-<name>` and include `dev`, `validate`, and `zip` scripts. These template
changes do not alter existing projects.
