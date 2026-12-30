# Frontend lifecycle

The host calls `createInstance(container, ctx)` once for each mounted plugin instance. It may return a
`PluginInstance` or a promise for one. Return an object with `unmount()` so framework roots, DOM listeners, and work
the plugin started can be released; `unmount()` may also return a promise. Widgets read the size of their tile from
`ctx.tile.size` and `ctx.tile.size$`, in pixels, in the desktop grid and in the mobile layout; see
[Tile size](tile-size.md). `onResize({w, h})` is deprecated in 0.8: the desktop dashboard still calls it once after
mount with the tile's size in grid units, then on every resize, and the mobile layout does not call it. Pages do not
receive widget resize calls. Widgets can also add actions to the tile header or render their own content in a header
slot. `ctx.tile.fitHeight()` asks the desktop grid to fit a widget to its content once. See
[Tile header and fit height](tile-header.md).

```ts
import type {PluginContext, PluginInstance} from '@mndw/sdk';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  ctx.appearance.theme$.subscribe((theme) => {
    container.dataset.theme = theme;
  });
  ctx.appearance.palette$.subscribe((palette) => {
    container.dataset.paletteTokenCount = String(Object.keys(palette).length);
  });

  const ticker = ctx.timers.createTicker();
  ticker.start(1000);
  ticker.tick$.subscribe(({timestamp}) => {
    container.dataset.lastTick = String(timestamp);
  });

  if (ctx.kind === 'widget') {
    ctx.tile.size$.subscribe(({widthClass}) => {
      container.dataset.size = widthClass;
    });
  }

  return {
    unmount(): void {
      container.replaceChildren();
    },
  };
}
```

## Context streams

The live getters `ctx.appearance.theme`, `ctx.appearance.palette`, and `ctx.i18n.locale` return current snapshots.
Subscribe to their Observables when the UI needs updates over time. This table shows whether each stream emits its
current value on subscribe:

| Stream | Emits | Current value on subscribe? |
| --- | --- | --- |
| `ctx.appearance.theme$` | Current host theme and later theme changes | Yes |
| `ctx.i18n.locale$` | Current locale and later locales after their plugin catalogs are applied | Yes |
| `ctx.appearance.palette$` | Current applied palette and later palette changes | Yes |
| `ctx.pageRoute.childPath$` | Current page child path and later navigation | Yes; pages only |
| `ctx.events.select$(topics, {replay: n})` | Events matching granted topics; `replay: n` delivers the newest n retained events first | No; errors without a matching event capability |
| `ctx.events.resync$` | A signal to refresh after an event-stream resync | No; completes without event capabilities |
| `ticker.tick$` | Periodic ticks after `ticker.start()` | No |

The host completes every stream it handed you on unmount. `i18n.locale$` emits a locale after the matching plugin
catalog has been applied. You do not need to unsubscribe from context streams; unsubscribe temporary subscriptions
for work you started, such as timers or request streams. Each `ctx.timers.createTicker()` call returns one handle for a
ticker use. The host destroys every
handle on unmount, and its `tick$` completes then too.

`ctx.pageRoute` exists only in a page's context, and `ctx.tile` and the deprecated `ctx.setTileTitle` only in a tile's.
`ctx.events` and `ctx.backend` always exist; event subscriptions require matching manifest capabilities, and a
missing backend declaration produces a client that rejects with `BACKEND_NOT_DECLARED`. Check the context kind before
using a page route:

```ts
if (ctx.kind === 'page') {
  void ctx.pageRoute.navigate('/details');
}

ctx.events.select$('wan').subscribe((event) => {
  console.info(event.topic);
});

// Ask for retained history explicitly; without it the subscription is live-only.
ctx.events.select$('wan', {replay: 20}).subscribe((event) => {
  console.info(event.topic);
});

// Use ctx.backend.call('status', {as: 'json', signal: ctx.signal}) for decoded responses.
```

A subscription delivers live events only: events published after it starts, nothing older. Pass
`{replay: n}` to receive the newest n retained events first, oldest first, then the live events. The daemon
retains a bounded history, so a larger n returns whatever it still holds. Only the asking subscription
receives history, and no event reaches it twice. After a reconnect the host delivers the events published while
it was disconnected to every subscription, regardless of `replay`, so an asking subscription may receive more
than n older events, all in order. `ctx.events.resync$` emits after that catch-up finishes, or when the host could
not recover the gap; refresh plugin state when it emits. Events are deeply frozen; do not mutate them.

Event capabilities name root prefixes: `events:wan` grants `wan.*`, and `events:net` grants `net.*`. In 0.9:

- `wan.connected` and `wan.disconnected` report connection-hook changes.
- `wan.internet_lost` and `wan.internet_restored` report what the device itself finds when it checks internet access.
  Both require **Background router access**; `events:wan` already grants them.
- A loss and recovery in one log read cancel each other. When the pair spans reads, subscribers see a loss then
  recovery with `down_ms` based on mndw's observation times, usually about one poll interval.
- `events:net` remains valid, but `net.dns_changed` and `firmware.available` are no longer event topics. A dotted
  capability such as `events:net.dns_changed` fails manifest validation. `events:firmware` remains a valid root prefix
  and appears as a raw `firmware` entry in approval.
- At startup, a WAN hook can arrive before the device's clock is set, so its event timestamp can be inaccurate and
  then jump when the clock is synchronized. Event IDs use the same clock; use delivery order across boot instead of
  sorting by timestamp or ID.
- `net.dhcp_lease` reports a new lease as `add`, a client release as `remove`, and omits renewals. Its `hostname` may
  be absent.
- `net.client_new` comes once for a client mndw has not seen in the last 90 days, while `net.dhcp_lease` comes for
  each new lease of the same client. It needs **Background router access** and can be up to 5 minutes late, because
  mndw reads the device's client list every 5 minutes; `events:net` already grants it. A client that is registered on
  the device is never reported as new. mndw also stays silent, and only learns the clients, on the first read that
  finds any client after its memory was empty (a first start, or after it was cleared) and on the first read after
  more than 24 hours without a read; when more than 10 new clients come in one read; and while its memory is full.
  The memory holds 500 clients: when more come, the oldest are forgotten, and until the last forgotten client would
  have expired anyway (up to 90 days) mndw cannot tell a returning client from a new one, so it reports none. A
  network that has more than 500 clients within 90 days gets no `net.client_new` at all. `name`, `ip`, `link`, `band`
  and `node` (an extender's cid) are absent when the device list has no such part; `random_mac` is true for a locally
  administered address, which a phone may change, so the same phone can then come again as a new client.
- `auth.login` omits sessions whose method is `none`. Keenetic devices do not write a log line for a wrong password,
  so no failed-login event can be emitted for it.
- `button.pressed.gesture` uses Keenetic's documented `click`, `double-click`, and `hold` names. The hook values are
  assumed from those documented names.

## One plugin, two surfaces

A page plugin whose manifest has a [`widget` block](/guides/manifest#a-page-with-a-dashboard-tile) is mounted in two
places: as a tile on the dashboard and as its page. The module exports one `createInstance`; the host calls it once
per mounted surface, and `ctx.kind` says which one it is. Never author `kind` yourself: the host sets it.

```ts
import type {PluginContext, PluginInstance} from '@mndw/sdk';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  if (ctx.kind === 'widget') {
    ctx.tile.setTitle(ctx.i18n.t('tile.title'));
    container.textContent = ctx.i18n.t('tile.summary');

    const open = document.createElement('button');

    open.textContent = ctx.i18n.t('tile.open');
    open.addEventListener('click', () => {
      ctx.navigation.navigate({kind: 'plugin-page', plugin: 'my-plugin'});
    });
    container.append(open);
  } else {
    container.textContent = ctx.i18n.t('page.title');
  }

  return {
    unmount(): void {
      container.replaceChildren();
    },
  };
}
```

What the two surfaces share and what they keep apart:

| | Tile | Page |
| --- | --- | --- |
| `ctx.kind` | `'widget'` | `'page'` |
| `ctx.tile` (title, actions, `size`), `ctx.setTileTitle`, `onResize` (deprecated) | yes | no |
| `ctx.pageRoute`, `ctx.navigation.guard` | no | yes |
| `ctx.storage.instance` | its own data in this browser, keyed by the tile id `<name>:<n>` (the first tile is `<name>:1`) | its own data in this browser, keyed by `<name>:page` |
| `ctx.storage.shared` | the plugin's data on the device | the plugin's data on the device |
| `ctx.backend` | the plugin's | the plugin's |

A tile and the page never run at the same time in one browser tab, so the tile reads what it shows when it mounts and
needs no live link to the page. To send the user to the page, call `ctx.navigation.navigate` with a `plugin-page`
target as above.

A page's `storage.instance` used `<name>:1` before the host supported page tiles. That is also the key the plugin's
first tile uses, so the page now uses `<name>:page`. Before loading any plugin modules, the host checks for existing
page data under `<name>:1` and moves it to `<name>:page` when no tile counter or `:page:` key exists. The loader makes
this check after the initial list load and whenever `syncPlugins()` processes a recovered list, before modules from
that list load. The key checks make the move happen once. A plugin that already has tiles (it was a widget before)
keeps its tile data where it is.

## Where plugin data lives

A plugin can keep data in three places. Pick by who should see it.

| Place | Who sees it | Use it for |
| --- | --- | --- |
| `ctx.storage.shared` | everyone, in every browser: it is stored on the device | settings that belong to the device, such as a threshold the whole household agrees on |
| `ctx.storage.instance` | this browser only: one set for each tile and one for the page | choices of one screen, such as visible columns or "do not ask again" |
| a backend's own storage | the backend only (see the [backend guides](/guides/backends)) | data the plugin's program needs, or more than 64 KiB |

`ctx.storage.shared` keeps one set of keys and values per plugin on the device. The tile and the page see the same
set, so do all browsers and everyone who signs in. It stays when the plugin is updated or switched off. Deleting the
plugin with its data removes it; deleting without its data keeps it, and an installed-again plugin finds it. A
plugin's backend cannot read it, and no backup includes it. Do not store secrets: every plugin on the page, and
everyone who can sign in to mndw, can read it.

The limits are exported as `pluginStorageLimits`. Sizes count the UTF-8 bytes of every key plus every value:

| Limit | Value |
| --- | --- |
| One plugin | 64 KiB, and 256 keys |
| One key | 128 bytes |
| All plugins together | 1 MiB |

Text with a lone surrogate (half of a pair, such as `'\ud800'`) is refused.

Every call of `ctx.storage.shared` can reject with a `PluginStorageError`. Its `code` says why. A call of
`ctx.storage.instance` can reject with the browser's own error, when the browser's space is full or its storage is
turned off; that error has no such code.

| Code | Meaning |
| --- | --- |
| `QUOTA` | This plugin has used its 64 KiB or its 256 keys. |
| `DEVICE_FULL` | All plugins together have used 1 MiB, or the disk is full. |
| `INVALID` | The key is over 128 bytes, or a key or value is not well-formed text. |
| `UNAVAILABLE` | The device did not answer or refused the request, the login ended, the plugin is no longer installed, or it was deleted and installed again since this page read its data. |

When a call of `ctx.storage.shared` fails, mndw shows the person a warning itself, once per plugin and page visit. It
shows none for `INVALID`, none when the login ended or the plugin was deleted, and none when the person has to sign in
again. Do not show a second message of your own: catch the error and keep showing what was saved before.

After a read fails, further calls of that plugin reject at once for 5 seconds, and then mndw asks the device again. A
save that gets no answer, times out, or meets an error of the device (other than "full") is sent again after 1 and
after 3 seconds before the call rejects. A save that the device refused on purpose, such as one over a limit, is not
sent again.

`get` rejects too, not only `set`: when the device does not answer, the value is not "missing", it is unknown. So
never treat a failed read as "use the defaults and save them". Three rules keep settings safe:

1. **Do not save after a failed read.** Show the defaults if you must, but write nothing until a read has worked.
2. **Read again right before you write, and change only what the person changed.** Another browser may have saved
   a different value since your page loaded.
3. **Save when the person changes something, not in `unmount`.** When the person signs out, mndw ends the login's
   storage before it unmounts the plugins, so a `set` in `unmount` is dropped without an error. Before 0.9 such a save
   worked.

```ts
import {PluginStorageError} from '@mndw/sdk';

interface Settings {
  threshold: number;
  interval: number;
}

const DEFAULTS: Settings = {threshold: 70, interval: 5};

const readSettings = async (): Promise<Settings> => {
  const text = await ctx.storage.shared.get('settings');

  return text === null ? DEFAULTS : {...DEFAULTS, ...(JSON.parse(text) as Partial<Settings>)};
};

export const saveThreshold = async (shown: Settings, threshold: number): Promise<Settings> => {
  try {
    // A failed read rejects here, so nothing is written. The other settings are kept as the device has them now.
    const current = await readSettings();
    const next = {...current, threshold};

    await ctx.storage.shared.set('settings', JSON.stringify(next));

    return next;
  } catch (error) {
    if (error instanceof PluginStorageError) {
      // mndw has already warned the person. Keep showing what was saved before.
      return shown;
    }

    throw error;
  }
};
```

The last write of a key wins; writes to different keys never overwrite each other. An open page is not told about a
change from another browser. `get` returns it when the page's last read is more than 2 seconds old; before that it
answers from the copy it has. A `get` right after your own `set` answers with the value you set.

mndw sends writes that come close together as one request, about 0.3 seconds after the last call and at most 1 second
after the first. So a write is a request to the device, not to the disk each time: write when the person changes
something, not in a loop. `set` resolves when the device has saved the value; wait for it for data you cannot lose.
When the page closes, mndw tries to send what is still waiting, but a browser may drop that request. When the person
signs out, mndw waits up to 2 seconds for the waiting saves.

If the plugin was deleted and installed again since the page read its data, the calls of that page reject with
`UNAVAILABLE` and the person is asked to reload the page. Nothing that page knew is written into the new data.

In tests, `createTestPluginContext` gives `storage.shared` the limits of the device: a key over 128 bytes, text that is
not well-formed, more than 64 KiB or 256 keys reject with `INVALID` or `QUOTA`, as on the device. `storage.instance` has
no limits. The test storage does not model a full device (`DEVICE_FULL`), a missing answer (`UNAVAILABLE`) or another
browser. Its calls reject and never throw.

To start a test with values, or to share values between two contexts (two browsers), make the storage yourself with
`createTestPluginStorage` from `@mndw/sdk/testing`, and pass it as `storage.shared`. `limits` is `'device'` (the
device's limits) or `'none'` (no limits, the default). The values in `entries` go through the same checks, and the call
throws when one does not pass:

```ts
import {PluginStorageError} from '@mndw/sdk';
import {createTestPluginContext, createTestPluginStorage} from '@mndw/sdk/testing';

const shared = createTestPluginStorage({
  entries: {settings: JSON.stringify({threshold: 80, interval: 5})},
  limits: 'device',
});
const laptop = createTestPluginContext({storage: {shared}});
const phone = createTestPluginContext({storage: {shared}});

await laptop.context.storage.shared.set('settings', JSON.stringify({threshold: 90, interval: 5}));

// The phone sees what the laptop saved.
console.log(await phone.context.storage.shared.get('settings'));

try {
  await laptop.context.storage.shared.set('x'.repeat(200), '1');
} catch (error) {
  // A key over 128 bytes: the code is 'INVALID'.
  console.log(error instanceof PluginStorageError ? error.code : error);
}
```

To test what the plugin does when a call fails, pass a storage whose calls reject:

```ts
import {PluginStorageError} from '@mndw/sdk';
import {createTestPluginContext} from '@mndw/sdk/testing';

const reject = (): Promise<never> => Promise.reject(new PluginStorageError('UNAVAILABLE', 'no answer'));

const failing = createTestPluginContext({
  storage: {
    shared: {get: reject, set: reject, delete: reject, keys: reject},
  },
});
```

## Cancellation and resource ownership

The host aborts `ctx.signal` with a standard `AbortError` DOMException when it disposes a context: widget removal,
leaving a page, plugin reload, or disable. Pass it to cancellable requests, and check `ctx.signal.aborted` after every
`await` in asynchronous `createInstance` work before updating UI or starting more work.

```ts
import {BackendError, type PluginContext, type PluginInstance} from '@mndw/sdk';

export async function createInstance(container: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  try {
    const status = await ctx.backend.call<unknown>('status', {as: 'json', signal: ctx.signal});
    if (ctx.signal.aborted) {
      return {unmount() {}};
    }

    container.textContent = JSON.stringify(status);
  } catch (error) {
    if (ctx.signal.aborted) {
      return {unmount() {}};
    }

    if (error instanceof BackendError) {
      console.error(error.message, {code: error.code, retryable: error.retryable});
      container.textContent = error.message;

      return {unmount() { container.replaceChildren(); }};
    }

    throw error;
  }

  return {unmount() { container.replaceChildren(); }};
}
```

| Resource owner | Resources | Cleanup |
| --- | --- | --- |
| Host | Context streams, tickers, overlays, event facades | Ended or disposed automatically with context |
| Plugin | Fetch/backend/telemetry requests, sockets, retry/polling loops, own timers, RCI subscriptions | Pass `ctx.signal` where supported; otherwise listen for its `abort` event or clean up in `unmount()` |

The host disposes context immediately even while `createInstance` is pending. If initialization later returns an instance,
the host calls its `unmount()`; `ctx.signal` lets the plugin stop work before that promise settles.

`ctx.backend.call()` is the usual choice for route requests: it decodes JSON, text, or blob data and reports platform
failures and plugin-owned non-OK responses as `BackendError`. `ctx.backend.fetch()` also throws `BackendError` for
platform failures, but returns the raw plugin response, including its own non-OK status. The daemon marks platform
errors with `X-Mndw-Error: 1`, so plugin backends may return any JSON shape. Read `message`, `code`, and `retryable` to
present failures or decide whether retrying can help. Use `fetch()` when code needs raw headers, exact status/body
handling, or a streaming body.

## Linking to host pages

Use `ctx.navigation` to link to the dashboard, packages, settings (optionally a tab), or an installed, routable page
plugin by manifest name. A plugin-page `path` is relative to that page's base route: no leading slash, `.` or `..`
segments, query (`?`) or fragment (`#`), URL scheme, or backslash. For an unknown target, including an uninstalled or
non-routable page plugin, `href()` returns `undefined` and `navigate()` returns `false`; neither throws.

Render an anchor only when `href()` returns a URL. Prevent its default action only when `navigate()` handles the click:

<!-- docs-check: skip -->
```vue
<script setup lang="ts">
import type {PluginContext} from '@mndw/sdk';

const {ctx} = defineProps<{ctx: PluginContext}>();
const target = {kind: 'settings', tab: 'general'} as const;
const href = ctx.navigation.href(target);

function openSettings(event: MouseEvent): void {
  if (ctx.navigation.navigate(target)) {
    event.preventDefault();
  }
}
</script>

<template>
  <a v-if="href !== undefined" :href="href" @click="openSettings">General settings</a>
</template>
```

A page plugin that holds unsaved work can ask before the user leaves it, through a menu item, a link, `navigate()`, the
back button, logout, or closing the tab. Register `ctx.navigation.guard({canLeave, canUnload})`. `navigate()` returning
`true` then means the host accepted the request, not that the page has changed. See
[Asking before the user leaves a page](/guides/leaving-a-page).

`ctx.telemetry.fetchProjected(range)` returns a Promise for projected telemetry data, not a stream. It
accepts an `AbortSignal` when the request should be cancelled during teardown.
Each projected series carries a `unit` string. Known units are `percent` and `celsius`; future or
plugin-specific units pass through unchanged. Show an unknown unit as received, and use
`isKnownTelemetryUnit` when behavior depends on a known unit:

```ts
import {isKnownTelemetryUnit} from '@mndw/sdk';

const unitLabel = (unit: string): string => {
  if (isKnownTelemetryUnit(unit)) {
    return ({percent: '%', celsius: '°C'} as const)[unit];
  }

  return unit;
};

const readUnitLabels = async (): Promise<string[]> => {
  const snapshot = await ctx.telemetry.fetchProjected('1h');

  return Object.values(snapshot.keys).map((series) => unitLabel(series.unit));
};
```

## Framework helpers

Svelte treats an Observable as a store. The context object itself is not reactive; assign a context
stream to a local variable and read it with the `$` prefix:

```svelte
<script lang="ts">
import type {PluginContext} from '@mndw/sdk';

let {ctx}: {ctx: PluginContext} = $props();
// The host passes one context for the plugin's lifetime.
// svelte-ignore state_referenced_locally
const theme$ = ctx.appearance.theme$;
</script>

<p>Theme: {$theme$}</p>
```

`theme$` still emits the current theme on subscribe, so it is ready at first render. Use the same
pattern for `ctx.i18n.locale$` and `ctx.appearance.palette$`.

Vue helpers convert context Observables into scope-bound refs. `useTheme` and `useLocale` read the
matching stream; `useObservable` adapts any other context stream. `useTranslator` makes
localization updates reactive in the same component:

```vue
<script setup lang="ts">
  import type {PluginContext} from '@mndw/sdk';
  import {useLocale, useObservable, useTheme, useTranslator} from '@mndw/sdk/vue';

  const {ctx} = defineProps<{ctx: PluginContext}>();
  const theme = useTheme(ctx);
  const locale = useLocale(ctx);
  const palette = useObservable(ctx.appearance.palette$, ctx.appearance.palette);
  const translator = useTranslator(ctx.i18n);
</script>

<template>
  <p>{{ theme }} · {{ locale }} · {{ translator.locale }} · {{ Object.keys(palette).length }}</p>
</template>
```

In Angular, `toSignal` exposes an Observable as a signal. `createTranslatorSignals` tracks catalog
changes and ties its subscription to `DestroyRef`:

```ts
import {type DestroyRef} from '@angular/core';
import {toSignal} from '@angular/core/rxjs-interop';
import type {PluginContext} from '@mndw/sdk';
import {createTranslatorSignals} from '@mndw/sdk/angular';

export function pluginState(ctx: PluginContext, destroyRef: DestroyRef): object {
  return {
    theme: toSignal(ctx.appearance.theme$, {initialValue: ctx.appearance.theme}),
    palette: toSignal(ctx.appearance.palette$, {initialValue: ctx.appearance.palette}),
    translator: createTranslatorSignals(ctx.i18n, destroyRef),
  };
}
```

Framework adapters should also release their own mount. For example, Svelte's `unmount(app)` may be
asynchronous; return or await that promise if teardown must finish before the host continues. Do not
rely on removing DOM nodes alone to stop plugin-owned work. The
[Hello widget entry](https://github.com/Eralde/mndw/blob/master/plugins/examples/hello-widget/src/index.ts)
shows the Svelte adapter; its component also invalidates an in-flight request on destroy.

### Components in overlays

`ctx.overlay.open()` calls `mount(target, layer)` after the host creates the dialog shell. Mount
the component into `target`, then pass `layer.setCleanup` a function that unmounts it. The host
runs the cleanup when the overlay closes, the plugin unmounts, or mounting fails.

At 720 px wide and below, the host's phone layout turns modal and drawer overlays into full-width bottom sheets,
including plugin dialogs: the host drops the requested width, height and limits, and sizes the dialog to its content
up to the viewport height. Keep dialog content usable at that width and let it scroll inside the dialog body rather
than relying on a fixed dialog size.

Above 720 px the host keeps your sizes, but a modal or drawer is never wider or higher than the window (a modal also
keeps a 16 px margin); wider content scrolls inside the dialog body. A percentage counts from the window. A limit
(`maxWidth`, `maxHeight`) needs a unit or a percentage; one without a unit, such as `'900'`, is ignored.

Svelte:

```ts
import {mount, unmount} from 'svelte';
import type {PluginContext} from '@mndw/sdk';
import SettingsDialog from './SettingsDialog.svelte';

export function openSettings(ctx: PluginContext): void {
  ctx.overlay.open({
    kind: 'modal',
    title: 'Settings',
    mount(target, layer) {
      const app = mount(SettingsDialog, {target, props: {ctx}});
      layer.setCleanup(() => unmount(app));
    },
  });
}
```

Vue:

```ts
import {createApp} from 'vue';
import type {PluginContext} from '@mndw/sdk';
import SettingsDialog from './SettingsDialog.vue';

export function openSettings(ctx: PluginContext): void {
  ctx.overlay.open({
    kind: 'modal',
    title: 'Settings',
    mount(target, layer) {
      const app = createApp(SettingsDialog, {ctx});
      app.mount(target);
      layer.setCleanup(() => app.unmount());
    },
  });
}
```

The host owns focus, dismissal, backdrop, and accessibility. A dialog closes by calling
`layer.close(result, 'action')` from a component callback; await `session.closed` if the caller
needs the result. The
[device-traffic example](https://github.com/Eralde/mndw-examples/blob/master/plugins/device-traffic-widget/src/open-settings-dialog.ts)
closes its Svelte dialog with `layer.close`; the built-in
[device-info widget](https://github.com/Eralde/mndw/blob/master/plugins/builtin/device-info-widget/src/services/open-settings-dialog.ts)
mounts a Vue component the same way, opened from its
[tile header action](https://github.com/Eralde/mndw/blob/master/plugins/builtin/device-info-widget/src/App.vue). Angular
keeps `mountComponentInOverlay`, described under
[Angular lifecycle helpers and overlays](#angular-lifecycle-helpers-and-overlays).

### Initial focus in dialogs and drawers

When a modal or drawer opens, the host moves focus into your content. It looks for the first element inside `target`
that has the `data-overlay-initial-focus` attribute. If there is none, it focuses the first tabbable element inside
`target`. The shell's own title and close button never take part in this search. Focus always ends up inside the
dialog: if the marked element cannot take focus, focus goes to the first control of the dialog as a whole, which is the
close button when it is shown, even if your content has controls. With no close button, it is the first control in
your content, and with no control at all, the dialog container itself. If focus is already inside the dialog when the
host acts, for example because the user clicked a field, the host leaves it there.

The marker is found only in the regular DOM under `target`, not inside a shadow root. If you put it on an element in a
custom element's shadow tree, for example in an Angular component with `ViewEncapsulation.ShadowDom`, the host ignores
it and uses the first-tabbable fallback. Put the marker on an element you render into `target` itself.

Use the marker when the first tabbable element is not where a user should start. In a long dialog, put it on a static
heading and give the heading `tabindex="-1"`, so a screen reader starts reading at the heading instead of at a control.
Make the marked element focusable, so it gets the focus you chose rather than the fallback: a native control, an
element with a `tabindex`, or an `@mndw/ui` control such as `mndw-input` or `mndw-button`. To start on a control, mark
the control itself; do not wrap it in a `tabindex="-1"` element. The same attribute works in any framework,
because the host only looks at the DOM:

```html
<h3 tabindex="-1" data-overlay-initial-focus>Interface eth0</h3>
```

The host picks the element one animation frame after the layer becomes ready. A layer is ready when `mount` returns, or,
when `mount` returns a promise, when that promise resolves. Content must be in `target` by then:

- Render the component synchronously in `mount`, as the Svelte and Vue examples above do, or `await` the render before
  `mount` resolves. Both work.
- Do not leave the marked element for later, for example inside an `{#if loaded}` block or behind a `setTimeout`. The
  host has already chosen by then and does not look again. With nothing to find, focus goes to the first control of
  the dialog itself, usually the close button. When there is no close button and no control at all, the dialog container
  takes focus. It stays there when your element appears. Render the heading at once and load the data below it.

When the dialog closes, however it closes (Escape, the close button, a drawer's outside click, `layer.close()`, plugin
unmount, or navigation), the host returns focus to the element that had focus when `open()` was called, as long as it is
still in the page and focus was left behind: still inside the dialog, on `body`, or nowhere. If focus has moved to
another element by the time the dialog finishes closing, the host leaves it there. While the dialog is open its focus
trap sends focus back, so move it in the cleanup you pass to `layer.setCleanup`, for example to the row a save just
added, or open the dialog with `trapFocus: false`. A dialog opened from inside another dialog returns focus to the
control in the dialog below, and that dialog returns it to the page when it closes in turn. Set `restoreFocus: false` to
opt out.

`trapFocus: false` neither moves focus into the dialog nor keeps Tab inside it, so Tab can walk out into the page behind
the backdrop. Prefer the marker to choose where focus starts. Popovers are different: they do not move focus on open,
and when one closes while it owns focus, focus returns to its anchor.

The host's own `ctx.overlay.confirm()` uses the same marker to start on Cancel for a `danger` confirmation and on
Confirm otherwise.


## Canonical async state

Use the SDK `LoadState<T, E>` union to represent an asynchronous capability consistently:

```ts
import type {LoadState} from '@mndw/sdk';

const initial: LoadState<string> = {status: 'idle'};
const loading: LoadState<string> = {status: 'loading'};
const ready: LoadState<string> = {status: 'success', data: 'connected'};
const refreshing: LoadState<string> = {status: 'refreshing', data: 'connected'};
const failedRefresh: LoadState<string, Error> = {status: 'error', error: new Error('offline'), data: 'connected'};
const unsupported: LoadState<string> = {status: 'unsupported', reason: 'Not available on this device'};
void [initial, loading, ready, refreshing, failedRefresh, unsupported];
```

A failed refresh retains prior `data`; an initial failure may omit it. `unsupported` is terminal for the plugin
instance lifetime. See the [SDK API](/api/sdk) for the complete union.

## Ticker timing

`ctx.timers.createTicker()` provides drift-corrected periodic updates. The host shares one worker across plugin tickers and
destroys each ticker with its context. `tick$` emits `{timestamp, drift}`; `start(periodMs)` starts it, `setInterval`
changes its period, `stop()` pauses it, and `destroy()` completes its stream. Explicit destruction is optional when
context teardown owns the handle.

```ts
import type {PluginContext} from '@mndw/sdk';

export function startClock(ctx: PluginContext, render: (timestamp: number, drift: number) => void): void {
  const ticker = ctx.timers.createTicker();
  const subscription = ticker.tick$.subscribe(({timestamp, drift}) => { render(timestamp, drift); });
  ticker.start(1000);
  void subscription;
}
```

The host ends the handle on plugin teardown, and plugin bundles do not include the worker. Unsubscribe only work
started by the plugin; context streams complete automatically.

## Plugin translations

`ctx.i18n` is a synchronous `PluginI18n` snapshot for the committed host locale. Catalog JSON is nested; dotted
lookup follows the tree and hyphens remain inside one key part. Missing translations return the raw key rather than
an empty string. `formatNumber()` and `formatDate()` follow the host locale; `direction` is the reserved literal
`'ltr'`.

Durations, sizes and speeds are formatted by the translator too, so units follow the language instead of staying in
English. `formatDuration(seconds, {style})` gives whole days, hours, minutes and seconds without the zero parts
(`'long'`: "27 minutes, 52 seconds" or "27 минут 52 секунды"; `'short'`: "27m 52s" or "27 мин 52 с").
`maxUnits` keeps only the first N non-zero units ("1d 3h" instead of "1d 3h 15m") for narrow cells; a value below 1
means no limit.
`formatBytes(bytes)` scales in decimal steps ("1.5 kB", "1,5 кБ"). `formatSpeed(bitsPerSecond)` does the same for a
bit rate, in bits (not bytes) per second: "500 b/s", "1.5 Kb/s", "2.0 Mb/s" and "2.0 Gb/s" in English, "1,5 кбит/с" and
"2,0 Мбит/с" in Russian; pass it as a chart's `valueFormatter` (see the bar and line chart pages). For any other unit,
pass `style: 'unit'` to `formatNumber()`; a speed from a router that already reports megabits is `megabit-per-second` or
`gigabit-per-second`, and the Russian suffix is written with a Cyrillic `с` ("100 Мбит/с").

```ts
import type {Translator} from '@mndw/sdk';

export function describeLink(t: Translator, speedMbps: number, uptimeSeconds: number, rxBytes: number): string {
  const speed = t.formatNumber(speedMbps, {style: 'unit', unit: 'megabit-per-second'});
  const uptime = t.formatDuration(uptimeSeconds, {style: 'long'});

  return `${speed}, ${t.formatBytes(rxBytes)}, ${uptime}`;
}
```

```json
{
  "wifi": {"encryption": {"disabled": "Unsecured"}, "band": {"2": "2.4 GHz Wi-Fi"}},
  "error": {"integer-only": "Only integer values are allowed"}
}
```

Use `wifi.encryption.disabled`, `wifi.band.2`, and `error.integer-only` as keys.

Three keys belong to mndw: `manifest.label`, `manifest.description` and `manifest.removalNote`. The first two give the
plugin's name and description in each language, and mndw reads them for the plugin list, the approval dialog and the
dashboard. The third is the [removal note](/guides/manifest#removal-note) in the delete dialog. Name every other key
yourself and group the keys by meaning, such as `action.*`, `status.*` and `error.*`.

Framework helpers keep child
components in sync: Svelte uses `createTranslator` from `@mndw/sdk/svelte`, Vue uses `useTranslator` from
`@mndw/sdk/vue`, and Angular uses `createTranslatorSignals` from `@mndw/sdk/angular` with `DestroyRef`. Angular roots
can provide one translator with `provideTranslator(ctx.i18n)` and child components inject `TRANSLATOR`. Vanilla code
uses `bindLocale` from `@mndw/sdk/bind-locale` and releases the returned subscription in `unmount()`.

```ts
import {bindLocale} from '@mndw/sdk/bind-locale';

export function bindPluginLocale(i18n: import('@mndw/sdk').PluginI18n, render: () => void): () => void {
  return bindLocale(i18n, render);
}
```

Template-reachable code must use framework helpers or audited vanilla render modules; raw `PluginI18n.t`,
`formatNumber`, `formatDate`, `formatDuration`, `formatBytes`, and `formatSpeed` calls are prohibited there. Typed lint
enforces this for Svelte and Angular. Vue SFCs are outside typed enforcement; generated locale-switch tests and packed
smoke tests cover their updates. The MWS tile-label adapter is the explicit lint exemption.

`@mndw/sdk/testing` exports `createTestI18n` for nested or flat dotted-key catalogs and
`createTestPluginContext()` for widget context fixtures. Test English and Russian with distinct values and assert the
values differ before switching locale. The context fixture exposes `setTheme`, `setLocale`, `setPalette`, `unmount`,
`tick`, and, with `{events: true}`, `emitEvent` and `resync`. For overlays, the backend client, and RCI answers see
[testing overlays, backends, and RCI](#testing-overlays-backends-and-rci).

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext({events: true});
const values: string[] = [];
const subscription = fixture.context.appearance.theme$.subscribe((theme) => { values.push(theme); });
fixture.setTheme('dark');
fixture.unmount();
subscription.unsubscribe();
void values;
```

Call `fixture.unmount()` after every test that creates a fixture, for example in `afterEach`. The fixture owns state
that outlives the test body: overlay layers it mounted into `document.body`, tickers and refresh loops, and the
`ctx.signal` your code listens to. `unmount()` removes the layers, stops the tickers and aborts the signal. A fixture
left mounted keeps its overlay DOM, so the document grows with every test, which slows a suite and can exhaust memory.
Calling `unmount()` twice is safe.

```ts
import {type TestPluginContext, createTestPluginContext} from '@mndw/sdk/testing';
import {afterEach} from 'vitest';

const fixtures: TestPluginContext[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }
});

export function createFixture(): TestPluginContext {
  const fixture = createTestPluginContext();

  fixtures.push(fixture);

  return fixture;
}
```

## Toasts

Use `ctx.toast` for brief feedback after an operation, such as a successful save or a failed connection. Keep persistent,
actionable, contextual, and field-validation state in the plugin view so users can find and act on it in context.

```ts
ctx.toast.success(ctx.i18n.t('settings.saved'));
ctx.toast.warning(ctx.i18n.t('connection.lost'), {key: 'connection'});
ctx.toast.dismiss('connection');
```

`ctx.toast.show()` accepts a message, optional `success`, `info`, `warning`, or `error` variant, optional replacement key,
duration, and action. The `success`, `info`, `warning`, and `error` shortcuts set the variant. Success and info messages
default to four seconds; warnings and errors stay until dismissed. Every toast shows the plugin's localized manifest label
above its message. Use catalog key `manifest.label` to localize that label.

Keys are scoped to one mounted plugin instance, so equal keys from another instance or host code do not replace each other.
Each instance can create up to eight new toasts per ten seconds; replacing a currently displayed keyed toast does not count.
The host warns once per plugin and browser window when it drops excess toasts. Unmount closes that instance's toasts with
actions; ordinary toasts remain until dismissal or their timer expires. Calls after unmount do nothing and warn once for that
instance. Action exceptions and rejected promises are contained and logged with the plugin name.

`createTestPluginContext()` records toast calls and handle dismissals in `fixture.toastCalls`:

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext();
fixture.context.toast.error('Could not save', {key: 'save'});
fixture.context.toast.dismiss('save');
fixture.unmount();
```

## Angular lifecycle helpers and overlays

`@mndw/sdk/angular` exports `createAngularPluginInstance` and `mountComponentInOverlay`. The root helper owns
application creation, root view attachment, mount-failure cleanup, and component/application teardown. It returns a
promise that resolves after mounting; await it from `createInstance` so mount failures reject into the host lifecycle.
Pass `provideTranslator(ctx.i18n)` when the component tree injects `TRANSLATOR`.

For overlay content, `ctx.overlay.open()` accepts modal or drawer options with optional `title`, `description`,
`showCloseButton`, sizing, focus, and dismissal settings, plus a `mount(target, layer, signal)` callback. The signal
aborts when closing starts; use it to cancel work tied to the overlay. The public `role` option accepts `'dialog'` or
`'alertdialog'`. An alertdialog marks a modal alert that interrupts the current task and requires a response. Use
`role: 'alertdialog'` for urgent warnings that need a response; `ctx.overlay.confirm()` already uses this role.
For Angular content, call `mountComponentInOverlay` from the root helper's `configure` callback with its `appRef`, the
overlay `target` and `layer`, and the child component type. The helper attaches the child view and registers
detach/destroy cleanup with the layer. A `setup(ref)` callback may return a cleanup function for subscriptions.
`ctx.overlay.createLayer()` creates popover or custom layers;
`ctx.overlay.closeAll()` closes overlays opened by this plugin instance. The host owns stacking, focus, dismissal,
backdrop, scroll lock, and overlay cleanup; plugins mount content into host-provided targets and register teardown.
Direct Angular mounting remains supported when these helpers do not fit. See the
[Angular SDK API](/api/sdk/angular) and [overlay API](/api/sdk).

Use `ctx.overlay.confirm()` for a host-owned confirmation dialog. Pass a required `title` and optional `message`,
`confirmLabel`, `cancelLabel`, `danger`, and `signal`. Omitted labels use the host catalog's localized Confirm and
Cancel labels. The promise resolves `true` only after confirmation; Cancel, Escape, outside click, plugin unmount, host
navigation, `closeAll()`, and the `signal` aborting resolve `false`. Aborting the signal closes the dialog; a signal
that is already aborted opens nothing and resolves `false`.

```ts
declare const deleteItem: () => Promise<void>;

const confirmed = await ctx.overlay.confirm({
  title: ctx.i18n.t('delete.title'),
  message: ctx.i18n.t('delete.message'),
  confirmLabel: ctx.i18n.t('delete.confirm'),
  danger: true,
});

if (confirmed) {
  await deleteItem();
}
```

Preset the result in plugin tests through `createTestPluginContext({overlay: {confirm}})`, or answer each call from
the test; see [testing overlays, backends, and RCI](#testing-overlays-backends-and-rci).

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext({overlay: {confirm: async () => true}});
```

## Testing overlays, backends, and RCI

`@mndw/sdk/testing` fakes the three services a plugin cannot get without the host. Each fake records what the plugin
did and fails the test when the plugin asks for something the test did not describe.

### Overlays

`createTestPluginContext()` gives `ctx.overlay` a test overlay. `open()` and `createLayer()` mount the plugin's
content into a container in `document.body`, so a test can query fields and click buttons. The fixture exposes the
same service as `fixture.overlay`:

- `layers` lists every layer in opening order; `openLayers` lists those still open. Each layer is the
  `OverlaySession` the plugin received, plus `options` (the recorded options, with `title` and `description` as last
  set by `update()`), `closeEvent`, and `mountError`. `hostElement` and `contentElement` are the layer's DOM.
- Close a layer with a result with `layer.close(result, 'action')`, or dismiss it as the host does with
  `layer.cancel()` (reason `escape`; pass `'outside-click'` or another host reason). `await layer.closed` to see the
  `{reason, result}` event. `ctx.overlay.closeAll()` closes every open layer; `fixture.unmount()` closes them with
  `plugin-unmount` and removes the container.
- `confirm()` calls are recorded in `fixture.overlay.confirms`. Without a preset `confirm`, a call stays pending until
  the test calls `confirms[i].answer(true)` or `answer(false)`. As in the host, where a confirmation is a dialog that
  any dismissal resolves to `false`, `ctx.overlay.closeAll()` and `fixture.unmount()` settle every pending confirm with
  `false`. A test that awaits a confirm and never answers it waits until the test times out. Confirms are a separate
  list, not entries of `layers`.

```ts
import type {PluginContext} from '@mndw/sdk';
import {createTestPluginContext} from '@mndw/sdk/testing';
import {expect} from 'vitest';

declare const openSettingsDialog: (ctx: PluginContext) => void;

const fixture = createTestPluginContext();

openSettingsDialog(fixture.context); // calls ctx.overlay.open({kind: 'modal', title: 'Settings', mount})

const [layer] = fixture.overlay.openLayers;

expect(layer?.options.title).toBe('Settings');
layer?.contentElement.querySelector<HTMLInputElement>('input[name="host"]')?.focus();
layer?.contentElement.querySelector<HTMLElement>('[data-testid="save"]')?.click();

await expect(layer?.closed).resolves.toEqual({reason: 'action', result: {host: '1.1.1.1'}});
```

The test overlay follows the host's layer lifecycle (`opening` until `markReady()`, the signal aborts and the cleanup
runs on close) but has no stacking, focus trap, positioning, or backdrop. A `mount` callback that throws or rejects
closes its layer as `mount-failed`, as in the host; the error is kept in `layer.mountError`. Use `createTestOverlay()`
for code that takes an `OverlayService` without a plugin context.

### Backend

`createTestBackend(routes)` returns a `BackendClient`. Each key is a route id; the value is the answer, or a function
of the call (`{kind, id, options}`) that may be async:

- a `Response` is cloned for each request (`call()` decodes it like the real client, so a non-OK status rejects with
  `HTTP_ERROR`);
- a string is a `text/plain` response, and any other value is a JSON response;
- a `BackendError` rejects the request. `testBackendErrors` builds the real error classes: `starting`, `unavailable`,
  `incompatible`, `maintenance`, `blocked`, `badGateway`, `disabled`, `notApproved`, and `unknownId`.

A function or a promise is awaited. If the request's `signal` aborts first, the request rejects with the signal's reason,
as `fetch` does, and an already aborted request never runs the route. WebSocket routes go in `{sockets}` and `status()`
answers from `{status}`. `backend.calls` is the call log in order;
`callsOf('fetch')` narrows it to one kind.

```ts
import {BackendStarting} from '@mndw/sdk';
import {createTestBackend, createTestPluginContext, testBackendErrors} from '@mndw/sdk/testing';
import {expect} from 'vitest';

const backend = createTestBackend({
  stats: {hosts: []},
  save: (call) => (call.options.body === undefined ? testBackendErrors.badGateway('save') : {ok: true}),
  start: testBackendErrors.starting('start', 3),
});
const fixture = createTestPluginContext({backend});

await expect(fixture.context.backend.call('start')).rejects.toBeInstanceOf(BackendStarting);
expect(backend.calls).toEqual([{kind: 'call', id: 'start', options: {}}]);
```

### RCI

`createTestRci(answers)` maps a command path to the router's answer: an object, `undefined`, an `Error` to fail with,
or a function of the query. Pass it as `device.rci`; `query()`, `queue()`, and `execute()` use it, and a batch gets one
result per query. `rci.requests` logs each call and `rci.queries` logs the queries one by one.

```ts
import {createTestPluginContext, createTestRci} from '@mndw/sdk/testing';
import {expect} from 'vitest';

const rci = createTestRci({
  'show.version': {title: '5.0'},
  'show.clock': (query) => ({echo: query.data}),
});
const fixture = createTestPluginContext({device: {rci}});

await expect(fixture.context.device.rci.query({path: 'show.version'})).resolves.toEqual({title: '5.0'});
```

### Unexpected requests

A route or command the test did not describe rejects with `TestUnexpectedRequestError`, so an uncaught call fails the
test. A plugin often catches backend and RCI errors and shows an error state, which would hide the mistake, so the
fakes also record every unexpected request; call `backend.assertNoUnexpected()` or `rci.assertNoUnexpected()` at the end
of the test (for example in `afterEach`) to fail on those.

## Page routes and backend errors

Page plugins use `ctx.pageRoute` for child paths. `childPath$` emits the normalized pathname; `navigate()` takes a
child pathname without query or hash, preserves ordinary percent encoding such as `%20`, and rejects malformed or
ambiguous paths. Failures use `PageRouteError` codes `INVALID_PATH`, `COMPLETED`, or `NAVIGATION_FAILED`;
`scrollToTop` defaults to `true`.

The always-present `ctx.backend` client exposes `fetch`, `call`, `socket`, and `status`. Without a manifest `backend`
field, `fetch`, `call`, and `status` reject with `BACKEND_NOT_DECLARED`; `socket()` throws that error synchronously.
Author errors from `fetch`, `call`, and `status` reject rather than throw during invocation. Every backend failure
extends `BackendError` and exposes a `code`; switch on it or use `instanceof BackendError`. Codes include
`BACKEND_NOT_DECLARED`, `UNKNOWN_ID` (`BackendUnknownId`), `NOT_APPROVED` (`BackendNotApproved`), `DISABLED` (`BackendDisabled`),
`TRANSPORT_MISMATCH` (`BackendTransportMismatch`), `BACKEND_STARTING` (`BackendStarting`),
`BACKEND_UNAVAILABLE` (`BackendUnavailable`), `BACKEND_INCOMPATIBLE` (`BackendIncompatible`),
`BACKEND_MAINTENANCE` (`BackendMaintenance`), `BACKEND_BLOCKED` (`BackendBlocked`), `BAD_GATEWAY`
(`BackendBadGateway`), and `STATUS_QUERY_FAILED` (`BackendStatusQueryError`). Errors tied to a route carry its
`id`; `BackendStatusQueryError` has no `id` and includes `httpStatus`. Starting and maintenance errors also carry
parsed integer `retryAfterSeconds` or `null`. Handle approval/disabled states as configuration, starting/maintenance
as retryable, and unavailable/incompatible/bad gateway as lifecycle or transport failure. The full error types are in
the [SDK API](/api/sdk).

`open` only means the WebSocket handshake completed. Client-speaks-first backends still need their initial command after
`open`; mndw may close the socket at once with one of the codes below, and anything sent before that close is dropped.
Do not report a command as delivered until the backend answers. On close, keep or re-queue the command and show the
converted error.

The close event carries an application code and the matching `BackendError.code` as its reason. Convert it with
`backendSocketCloseError` to get the same typed error class that `ctx.backend.fetch()` would return:

```ts
import {backendSocketCloseError} from '@mndw/sdk';

const handleTerminalClose = (event: CloseEvent): void => {
  const error = backendSocketCloseError(event, 'terminal');

  if (error) {
    console.error(error.message);
  }
};
```

The helper returns `undefined` for ordinary closes or codes outside the daemon contract. Converted
`BackendStarting.retryAfterSeconds` and `BackendMaintenance.retryAfterSeconds` are `null`; converted
`BackendBlocked.blockers` is empty because a close frame has no status details. Call `ctx.backend.status()` when you need
the current retry delay, activation blockers, or other lifecycle details.

`4006 BACKEND_MAINTENANCE` means a new connection was refused during maintenance; check status and retry when the backend
can serve again. `1012` with reason `mndw updating` means an existing session was ended; show an explicit reconnect
action instead of silently resuming it. Use `isBackendMaintenanceClose(event)` for that established-session close.

Close codes `4001`–`4009` are reserved for mndw. `4009 BACKEND_BUSY` is reserved but not sent yet; backend services must
not use any of these codes for their own closes. A backend's own HTTP refusal during its WebSocket handshake remains an
HTTP response and is not converted into one of these application close codes.

`instanceof` works on the errors mndw hands to your plugin, although your bundle carries its own copy of
`@mndw/sdk`: the error classes recognize each other across copies. This needs mndw and `@mndw/sdk` 0.5.0 or later;
on an older mndw, check `error.code` instead.
