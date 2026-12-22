---
prev:
  text: 'Upgrading 0.5 → 0.6'
  link: /guides/upgrading-to-0-6
next:
  text: 'Upgrading 0.7 → 0.8'
  link: /guides/upgrading-to-0-8
---

# Upgrading to 0.7

Version 0.7 moves to `@rci-tools/core` 0.7, where aborting an RCI request before it is sent cancels it. It also lets a
page plugin offer a dashboard tile, adds a leave guard for pages, and shares the router's interface data with every
plugin. The existing plugin code needs few changes.

Upgrade one version at a time and follow these guides in order: skipping a version may not work.

The breaking changes are:

- [Update the package ranges](#update-package-ranges).
- [Check requests that you cancel](#check-requests-that-you-cancel).
- [Update fake overlay layers in tests](#update-fake-overlay-layers-in-tests).

Some [behavior changes](#check-behavior-changes) need a look if your styles or tests touch the affected parts.
[What else is new](#what-else-is-new) lists additions that need no migration.

The `mndw create` changes affect new starter projects only. Existing projects are not rewritten.

## Update package ranges

Change `@mndw/sdk` and `@mndw/ui` to `^0.7.0`. If your plugin lists `@rci-tools/core`, change it to `^0.7.0` as well:

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.6.0",
    "@mndw/ui": "^0.6.0",
    "@rci-tools/core": "^0.6.1"
  }
}
```

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.7.0",
    "@mndw/ui": "^0.7.0",
    "@rci-tools/core": "^0.7.0"
  }
}
```

Then reinstall and rebuild. `@mndw/sdk` 0.7 asks for `@rci-tools/core` `^0.7.0` as a peer dependency, and the host
provides core 0.7.0 as a [shared dependency](/guides/validation-and-packaging), so `mndw pack` keeps it out of your
bundle.

A plugin built for 0.6 still loads on a 0.7 host. The host's version check never blocks a plugin; it compares the
versions stamped into the plugin's `mndw.lock.json` with the ones the host provides and only warns. For a 0.6 build the
upload screen warns that you can still install it, and **Settings → Plugins** shows the **Built for another SDK
version** and **Version mismatch** badges. The row text names each package that differs, for example
`@mndw/sdk @0.6 (this dashboard provides @0.7)`, and the same for `@mndw/ui` and `@rci-tools/core`. The badges go away
when you rebuild with the new ranges. Until then it uses the host's `@rci-tools/core` and `@mndw/ui` 0.7 and gets
its `ctx` from the 0.7 host, so the changed abort behavior below applies to it too. A plugin built for 0.7 on a 0.6
host warns the same way, and fails to load there when it imports `@mndw/sdk/interfaces`; see
[Network interfaces](/guides/interfaces#older-hosts). A plugin that uses another API added in 0.7, such as
`ctx.navigation.guard`, needs a 0.7 host.

The [package versioning guide](/guides/project-setup#package-versioning) explains how 0.x package ranges work.

## Check requests that you cancel

In `@rci-tools/core` 0.7.0 a query from `queue()` is dropped when its subscriber unsubscribes before the batch is sent:
it never reaches the router, and a `saveConfiguration` command in it is dropped too. Before, it was sent anyway. This
changes `ctx.device.rci.query(query, {signal})`: if the signal aborts before the request is sent, the request is
cancelled, writes and saves included. After the request is sent, aborting only stops waiting for the answer. It does
not roll back a write, as before. The change is in the batch queue; `execute()` bypasses it.

Plugin code is affected when it ends a request early. That is the case when it passes a signal to `query()`, and when it
unsubscribes from a `queue()` Observable, for example with `switchMap`, `takeUntil` or the `unsubscribe()` of a
component that unmounts.

Reads need no change: a cancelled read is simply not sent. For a write the user asked for, do not tie it to a signal or
subscription that can end before the send. Before:

```ts
import type {PluginContext} from '@mndw/sdk';

async function save(ctx: PluginContext, description: string): Promise<void> {
  // ctx.signal aborts when the widget is removed. Before 0.7 the write was still sent.
  await ctx.device.rci.query({path: 'system.description', data: description}, {signal: ctx.signal});
}
```

After:

```ts
import type {PluginContext} from '@mndw/sdk';

async function save(ctx: PluginContext, description: string): Promise<void> {
  // No signal: the write is sent even if the widget is removed while it waits in the queue.
  const response = await ctx.device.rci.query({path: 'system.description', data: description});

  if (ctx.signal.aborted) {
    return;
  }

  // Check the response status here; the plugin is still mounted.
  void response;
}
```

Keep the signal on requests that you really want to drop, such as a refresh the user replaced with a newer one. For
Observable code, guard a Save click stream with `exhaustMap` or `concatMap` instead of `switchMap`; the
[RxJS guide](/guides/rxjs) shows the pattern. The
[RCI guide](/guides/rci-api#read-one-value) describes `query()` and its options.

## Update fake overlay layers in tests

Two exported `@mndw/ui` types changed:

- `UiLayer.setTitle(title)` is now required. It retitles an open sheet; popover layers ignore it.
- `UiLayerOptions.restoreFocus` is removed. No overlay provider used it.

No public function installs an overlay provider, and the host adapts its own overlay service itself. A plugin is
affected only when it builds `UiLayer` or `UiLayerOptions` objects itself, for example a hand-made fake layer in a test.
Add `setTitle() {}` to such a fake and stop reading or setting `restoreFocus`. The `restoreFocus` option of the
overlay service that `ctx.overlay.open` takes is a different option and stays.

## Check behavior changes

**Table scrollbar.** `<mndw-table>` draws the shared thin scrollbar in its `viewport` part. The vertical gutter is now
`padding-inline-end`, set from `--mndw-scrollbar-gutter`, and no longer `scrollbar-gutter: stable`. Styles that set
`::-webkit-scrollbar` or `scrollbar-gutter` on `::part(viewport)` no longer apply; remove them, or set
`--mndw-scrollbar-gutter` if you need another gutter. See the [`<mndw-table>` reference](/ui/table).

**Deleting a plugin clears its browser data.** When an operator deletes a plugin and does not choose to keep its data,
`ctx.storage.shared` and `ctx.storage.instance` are cleared in that browser, and a tab that still has the plugin open
stops writing once it learns of the delete. Updates keep them. Other browsers keep their own copy. Do not depend on
this data surviving a delete without the keep-data choice.

**A page's `ctx.instanceId` changed.** A page's `ctx.instanceId` is now `<name>:page` instead of `<name>:1`. The host
moves only what the page saved with `ctx.storage.instance`. Data the page keys itself by `ctx.instanceId` stays under
`<name>:1`: files on its backend, IndexedDB, `sessionStorage`, its own `localStorage` keys and ids it sends in requests.
Migrate that data, or keep using `<name>:1` for it. Code that reads the `ctx.storage.instance` keys in `localStorage`
directly must now look under `<name>:page`. A page that does neither needs no change.

**Select names.** `<mndw-select>` now passes `aria-labelledby`, `aria-label`, `aria-describedby` and several other ARIA
attributes to its trigger, so a screen reader announces the hint and error of a `<mndw-field>` around a select. An
authored `aria-label` names the select instead of its `label` property. If you set both on one select, check which name
you want read. See [`<mndw-select>`](/ui/select).

**`mndw create` starters.** New projects name their translation keys by meaning (`plugin.title`, `action.*`,
`status.*`, `error.*`), keep only `manifest.label` and `manifest.description` from mndw without the `l10n.` wrapper,
and check in every test that no backend call went unanswered. The Go starter's tests use `createTestBackend()` from
`@mndw/sdk/testing`. These changes do not alter existing projects.

## What else is new

None of these needs a migration.

- **A page with a dashboard tile.** A `type: "page"` manifest may have a `widget: {size}` block, and the dashboard's
  **Add widget** list then offers the plugin next to its page. See [A page with a dashboard
  tile](/guides/manifest#a-page-with-a-dashboard-tile) and [one plugin, two surfaces](/guides/frontend-lifecycle#one-plugin-two-surfaces).
  A host older than 0.7 refuses such a manifest as `manifest contains unknown field "widget"`.
- **The page's instance storage moved once.** A page's `ctx.storage.instance` now uses the id `<name>:page` instead of
  `<name>:1`, so a page that also offers a tile does not share data with its first tile. The host moves the data an
  existing page saved there, once, on the first load after the upgrade, before any plugin module loads. See [the
  storage note](/guides/frontend-lifecycle#one-plugin-two-surfaces). The id itself changed too; see [Check behavior
  changes](#check-behavior-changes).
- **A leave guard for pages.** `ctx.navigation.guard()` lets a page ask before the user leaves it or closes the tab.
  Widgets have no `guard`. See [Asking before the user leaves a page](/guides/leaving-a-page).
- **Shared interface data.** `ctx.device.interfaces` gives every plugin the same read-only interface replies, which the
  host reads once, and `createInterfaces(ctx)` from `@mndw/sdk/interfaces` builds typed entities from them. The host
  provides `@rci-tools/interfaces` 0.2.2, and `@mndw/sdk` lists it as an optional peer `^0.2.0`.
  `ctx.device.interfaces.apply(queries)` sends writes with one configuration save and rejects with
  `InterfaceWriteError` when the router refuses one. `@mndw/sdk/testing` has a fake. See [Network
  interfaces](/guides/interfaces).
- **Plain Node tests for `@mndw/ui`.** Its locale catalogs now ship as JavaScript, so a plugin outside the mndw
  repository can test components that use `@mndw/ui` with Vitest without `server.deps.inline: ['@mndw/ui']`. If you
  added that setting only for this, you can remove it.
- **`mndw create` with any backend and framework.** `--backend go`, `c`, `cpp`, `lua` and `nim` work with every
  framework and with widgets as well as pages. A vanilla page with one of them now uses the vanilla starter, with
  `src/l10n.test.ts` instead of `src/index.test.ts`. See [Project setup](/guides/project-setup).
- **The examples have their own repository.** `ping-widget`, `device-traffic-widget`, `iperf-widget` and `smart-page`
  moved to [mndw-examples](https://github.com/Eralde/mndw-examples). Its release page has one release per mndw minor
  version with the router archives. The Lua, C++ and Nim backend guides now walk through the small test plugins in
  `plugins/tests`.
