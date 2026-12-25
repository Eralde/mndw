# Tile header and fit height

This guide covers widget tiles in mndw 0.8. Use `ctx.tile.setTitle()` for a translated tile title;
`ctx.setTileTitle()` is deprecated. If one plugin build must also run on mndw 0.7, check `'tile' in ctx` before using
the tile API. On 0.7, use the old setter and put the title and controls in the widget body:

```ts
if (ctx.kind === 'widget') {
  const tile = 'tile' in ctx ? ctx.tile : undefined;

  if (tile !== undefined) {
    tile.setTitle(ctx.i18n.t('tile.title'));
  } else {
    ctx.setTileTitle(ctx.i18n.t('tile.title'));
    // Add a settings button to the widget body instead of the header.
  }
}
```

## Choose actions or a header slot

Use `ctx.tile.setActions()` for buttons the host can draw and manage. It provides labels, keyboard behavior and a
single `⋯` menu, named “More actions”, when a narrow tile cannot fit every button. Use
`ctx.tile.useHeaderSlot()` when a framework component or other custom markup needs to sit in the header.

Choose one mode for each mount. Calling `setActions()` or `useHeaderSlot()` first locks that choice; calling the other
method later throws. `setActions([])` removes actions but still selects actions mode. The host needs one layout model
for the header, so it cannot arrange plugin buttons and plugin-owned markup together.

## Add header actions

Each action needs a stable `id`, a translated `label`, and an `onClick` handler. `icon` is optional. Without an icon,
the label is shown as a text button. With an icon, the label is hidden by default. Set `showLabel: true` to show the
label after the icon, or `showLabel: false` to keep the button icon-only. A visible label is the button's accessible
name; a hidden label supplies its accessible name, tooltip and menu text. Setting `showLabel: false` without an icon
throws.

Set `danger: true` for a destructive action. The host uses the danger color both inline and in the `⋯` menu. A danger
action cannot also be a toggle. Set `pressed` for a toggle; leave it out for a normal action. Set `disabled: true` to
disable a button. `onClick` receives `{anchor}`: the action's button, or the `⋯` menu button when the action is in the
menu. Pass `anchor` to a popover when the action opens one. A later `setActions()` call replaces the whole list. Keep
IDs stable for actions that remain so the host can keep their button and keyboard focus.

```ts
import type {TileAction} from '@mndw/sdk';

const actions: readonly TileAction[] = [
  {
    id: 'refresh',
    icon: 'refresh-cw',
    label: 'Refresh',
    showLabel: true,
    onClick: (): void => {},
  },
  {
    id: 'delete',
    label: 'Delete',
    danger: true,
    onClick: (): void => {},
  },
];
```

Examples below show a settings action and a toggle. Update the action list when the toggle changes.

### Svelte

Use a reactive effect to publish the current toggle state. The [ports widget][ports-example] shows a Svelte settings
action.

```svelte
<script lang="ts">
import type {WidgetPluginContext} from '@mndw/sdk';

let {ctx, t, openSettings}: {
  ctx: WidgetPluginContext;
  t: (key: string) => string;
  openSettings: () => void;
} = $props();
let showOffline = $state(false);

$effect(() => {
  ctx.tile.setActions([
    {
      id: 'settings',
      icon: 'settings',
      label: t('settings'),
      onClick: openSettings,
    },
    {
      id: 'show-offline',
      icon: 'eye',
      label: t('show-offline'),
      pressed: showOffline,
      onClick: () => { showOffline = !showOffline; },
    },
  ]);
});
</script>
```

### Vue

`watchEffect` republishes the list when the reactive toggle changes. The [clients widget][clients-example] uses this
pattern for its settings action.

```vue
<script setup lang="ts">
import {ref, watchEffect} from 'vue';
import type {WidgetPluginContext} from '@mndw/sdk';

const props = defineProps<{
  ctx: WidgetPluginContext;
  t: (key: string) => string;
  openSettings: () => void;
}>();
const showOffline = ref(false);

watchEffect(() => {
  props.ctx.tile.setActions([
    {
      id: 'settings',
      icon: 'settings',
      label: props.t('settings'),
      onClick: props.openSettings,
    },
    {
      id: 'show-offline',
      icon: 'eye',
      label: props.t('show-offline'),
      pressed: showOffline.value,
      onClick: () => { showOffline.value = !showOffline.value; },
    },
  ]);
});
</script>
```

### Angular

Create the effect in the Angular component's constructor, which has an injection context. The
[tx-rx chart][chart-example] uses a single `tile` input and sets it with `componentRef.setInput` in its plugin entry.

```ts
import {type ComponentRef, Component, effect, input, signal} from '@angular/core';
import type {WidgetTile} from '@mndw/sdk';

@Component({
  selector: 'app-header-actions',
  standalone: true,
  template: '',
})
export class HeaderActionsComponent {
  public readonly tile = input.required<WidgetTile>();
  private readonly showOffline = signal(false);
  protected readonly t = (key: string): string => key;
  protected readonly openSettings = (): void => {};

  public constructor() {
    effect(() => {
      const pressed = this.showOffline();

      this.tile().setActions([
        {
          id: 'settings',
          icon: 'settings',
          label: this.t('settings'),
          onClick: () => this.openSettings(),
        },
        {
          id: 'show-offline',
          icon: 'eye',
          label: this.t('show-offline'),
          pressed,
          onClick: () => this.showOffline.update((value) => !value),
        },
      ]);
    });
  }
}

declare const componentRef: ComponentRef<HeaderActionsComponent>;

componentRef.setInput('tile', ctx.tile);
```

### Vanilla TypeScript

Call the updater after mount and whenever your state changes. The host draws the button; you only pass its data.

```ts
let showOffline = false;

function updateHeader(openSettings: () => void): void {
  if (ctx.kind !== 'widget') {
    return;
  }

  const tile = ctx.tile;

  tile.setActions([
    {
      id: 'settings',
      icon: 'settings',
      label: ctx.i18n.t('settings'),
      onClick: openSettings,
    },
    {
      id: 'show-offline',
      icon: 'eye',
      label: ctx.i18n.t('show-offline'),
      pressed: showOffline,
      onClick: () => {
        showOffline = !showOffline;

        updateHeader(openSettings);
      },
    },
  ]);
}
```

### Narrow tiles

The host keeps the first actions inline and moves the remaining ones, starting from the last, into the `⋯` “More
actions” menu. Text buttons use more width, so they can cause actions to move into the menu sooner. A slot does not get
that menu. Its content can shrink and clip, so keep slot content short and watch its width with `ResizeObserver` if the
component needs a compact layout.

## Render in the header slot

`useHeaderSlot()` returns one host element for the current widget mount. Render into it using your framework and tear
down that framework root in the plugin's `unmount()`. When the context ends, the host detaches the slot and leaves its
children in place for your teardown.

### Svelte

```ts
import {mount, unmount} from 'svelte';
import type {PluginInstance, WidgetPluginContext} from '@mndw/sdk';
import HeaderStatus from './HeaderStatus.svelte';

export function mountHeader(ctx: WidgetPluginContext): PluginInstance {
  const header = mount(HeaderStatus, {target: ctx.tile.useHeaderSlot()});

  return {
    unmount(): Promise<void> {
      return unmount(header);
    },
  };
}
```

### Vue

Pass the slot element into the component as `headerSlot` and teleport header markup to it. The same Vue app can render
the widget body and teleport the header content.

```vue
<script setup lang="ts">
defineProps<{headerSlot: HTMLElement}>();
</script>

<template>
  <Teleport :to="headerSlot">
    <span class="connection-status">Connected</span>
  </Teleport>
</template>
```

In `createInstance`, call `const headerSlot = ctx.tile.useHeaderSlot()` and pass it to the component as the `headerSlot`
prop. Unmount the Vue app in the returned plugin instance.

### Angular

Give Angular an existing component type and use the slot as its host element. Attach the view to the application, then
detach and destroy it during plugin teardown.

```ts
import {ApplicationRef, EnvironmentInjector, createComponent, type Type} from '@angular/core';
import type {WidgetPluginContext} from '@mndw/sdk';

declare const HeaderStatusComponent: Type<unknown>;

export function mountHeader(
  ctx: WidgetPluginContext,
  app: ApplicationRef,
  injector: EnvironmentInjector,
): () => void {
  const header = createComponent(HeaderStatusComponent, {
    environmentInjector: injector,
    hostElement: ctx.tile.useHeaderSlot(),
  });

  app.attachView(header.hostView);

  return () => {
    app.detachView(header.hostView);
    header.destroy();
  };
}
```

### Vanilla TypeScript

Append your element to the slot and remove your own node during `unmount()`.

```ts
import type {PluginInstance, WidgetPluginContext} from '@mndw/sdk';

export function mountHeader(ctx: WidgetPluginContext): PluginInstance {
  const slot = ctx.tile.useHeaderSlot();
  const status = document.createElement('span');
  status.textContent = 'Connected';

  slot.append(status);

  return {
    unmount(): void {
      status.remove();
    },
  };
}
```

The slot has the fixed height of the tile header row: 2rem on desktop, and 2.75rem on touch screens and in the mobile
layout. It does not grow with your content, and dragging the tile does not start from the slot. Its width is flexible,
with room reserved for the title and close button; narrow tiles clip the slot content. Use a short label or icon, and
react to width changes if your component can simplify itself.

## Fit a tile to its content

Call `fitHeight()` from an action or another user control:

```ts
if (ctx.kind === 'widget') {
  const tile = ctx.tile;

  tile.setActions([
    {
      id: 'fit-height',
      icon: 'unfold-vertical',
      label: ctx.i18n.t('fit-height'),
      onClick: () => tile.fitHeight(),
    },
  ]);
}
```

The host measures the widget mount after laying it out at its content height, then adds the tile header and other frame
space and rounds up to whole grid rows. The result never goes below the manifest's minimum height (`minH`). The fit
runs once on the next frame; later content changes do not resize the tile automatically. A changed height is saved like
a manual resize, and the widget's `ctx.tile.size` and `onResize` report its new size. See [Tile size](/guides/tile-size).

`fitHeight()` works in the desktop grid. Mobile tiles already use their content height, so the call does nothing there.
There is no maximum height; a tile can extend below the viewport and the dashboard scrolls. Avoid a fit button for a
chart or table that fills the tile or owns a scroll area. Its size follows the tile, so it has no content height of its
own. A fit may leave the tile as it is, or stretch it to the whole list. The [Internet widget][internet-example] has
settings and fit actions; the [device-info widget][device-info-example] also offers fit height for its content.

## Test tile behavior

The SDK fixture records the current actions, runs an action with `click(id)`, counts fit requests, and removes a slot
from the document when unmounted.

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext();
let opened = false;

fixture.context.tile.setActions([
  {id: 'settings', icon: 'settings', label: 'Settings', onClick: () => { opened = true; }},
]);
fixture.tile.click('settings');
fixture.context.tile.fitHeight();

if (!opened || fixture.tile.actions[0]?.id !== 'settings' || fixture.tile.fitHeightCalls !== 1) {
  throw new Error('Tile action or fit request failed.');
}

fixture.unmount();
```

Use a separate fixture for slot mode because one mount cannot mix actions and a slot:

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext();
const slot = fixture.context.tile.useHeaderSlot();

slot.append(document.createElement('span'));
fixture.unmount();

if (fixture.tile.slot !== slot || slot.isConnected) {
  throw new Error('The fixture did not remove the header slot.');
}
```

[ports-example]: https://github.com/Eralde/mndw/blob/master/plugins/builtin/ports-widget/src/PortsWidget.svelte
[clients-example]: https://github.com/Eralde/mndw/blob/master/plugins/builtin/clients-widget/src/App.vue
[chart-example]: https://github.com/Eralde/mndw/blob/master/plugins/builtin/tx-rx-chart-widget/src/app/app.component.ts
[internet-example]: https://github.com/Eralde/mndw/blob/master/plugins/builtin/internet-widget/src/InternetWidget.svelte
[device-info-example]: https://github.com/Eralde/mndw/blob/master/plugins/builtin/device-info-widget/src/App.vue
