# Tile size

A widget's tile can be small or large, and a phone shows the same widget in a different layout. This guide shows how a
widget reads the size of its tile and shows more or less content to fit. It covers mndw 0.8; the tile size API comes
with `ctx.tile`, so a 0.7 host has neither.

Page plugins fill the content area and get no tile size. Use your own container queries there.

## What the host reports

The host measures the widget's container, the element it passes to `createInstance`, in CSS pixels. It reports the size
in two ways at once: as `ctx.tile.size` for JavaScript, and as a named container and data attributes for CSS.

```ts
interface TileSize {
  readonly layout: 'grid' | 'mobile';
  readonly width: number;
  readonly height: number | null;
  readonly widthClass: 'narrow' | 'medium' | 'wide';
  readonly heightClass: 'short' | 'medium' | 'tall' | 'auto';
  readonly grid: {readonly w: number; readonly h: number} | null;
}
```

`width` and `height` are the content size of the container, rounded. The classes come from fixed cut-offs in `rem`, so
they follow the user's font size the way CSS lengths do:

| Class | Rule | At the 16px default |
| --- | --- | --- |
| `narrow` | width below `22.5rem` | below 360px |
| `medium` | width from `22.5rem` up to `37.5rem` | 360px to 600px |
| `wide` | width from `37.5rem` | 600px and up |
| `short` | height below `12.5rem` | below 200px |
| `medium` | height from `12.5rem` up to `25rem` | 200px to 400px |
| `tall` | height from `25rem` | 400px and up |
| `auto` | the mobile layout | the tile grows with its content |

Use pixels, not grid units, to decide what fits. The same `w: 4` tile is about 325px wide on a 1280px screen and about
540px on a 1920px screen, and the mobile layout has no grid units at all. `grid` holds the units the desktop dashboard
uses; it is the number `onResize` used to get.

The default 4×4 tile is about 176px high, so it is already `short`. A widget that hides content on `short` changes its
default tile, so check what the manifest `size` gives before you choose that rule.

### The mobile layout

Below 720px the dashboard is one column and each tile grows with its content. There `layout` is `'mobile'`, `height`
is `null`, `heightClass` is `'auto'` and `grid` is `null`. `width` is real: a phone is usually `narrow`, a tablet
`wide`. A fixed pixel height would loop, because the content makes the tile taller, which would change the class,
which would change the content. Treat `auto` as "show the normal content".

### When the size changes

- `ctx.tile.size` is already measured when `createInstance` runs, so the first render needs no second pass.
- It changes when the user resizes the tile, when the sidebar opens or closes, when the window resizes and when the
  dashboard switches between the grid and the mobile layout. The host reports a change only when the rounded size,
  the layout or `grid` differs from the last one.
- A tile that is hidden or detached has no size. The host keeps the last size until it can measure again.
- When the plugin unmounts, `size` keeps its last value and `size$` completes.

## Follow the size with CSS

The host makes the widget's container a container named `mndw-tile`, so a plain container query works with any
cut-off:

```css
.my-widget .legend {
  display: none;
}

@container mndw-tile (width >= 22.5rem) {
  .my-widget .legend {
    display: block;
  }
}
```

The container constrains only the inline size, so [fit height](/guides/tile-header#fit-a-tile-to-its-content) and the
mobile layout can still measure your content's own height. `var()` is not allowed in a container condition, so write
the cut-off as a literal. The `rem` values in the table above match the classes.

A container query cannot see the height or the layout. For those, the host copies the classes to data attributes on
the same element, which is an ancestor of your own root element:

| Attribute | Values |
| --- | --- |
| `data-mndw-tile-layout` | `grid`, `mobile` |
| `data-mndw-tile-width` | `narrow`, `medium`, `wide` |
| `data-mndw-tile-height` | `short`, `medium`, `tall`, `auto` |

```css
[data-mndw-tile-height='short'] .my-widget .note {
  display: none;
}

[data-mndw-tile-layout='mobile'] .my-widget .toolbar {
  flex-wrap: wrap;
}
```

`mndw validate` accepts these three attributes in front of a selector that starts with your plugin's root class, as in the
example above. It still warns about `[data-mndw-tile-height='short'] p`, because the part after the attribute is not
under your root, and about any other `data-mndw-*` attribute. See
[validation and packaging](/guides/validation-and-packaging).

A widget that attaches an open shadow root, to its container or to a child element, can use the same
`@container mndw-tile` query from inside it. A shadow root on the container can also style with
`:host([data-mndw-tile-width='narrow'])`. A shadow root on a child element has no such host attribute: use the container
query, or follow the size in JavaScript and set a class on your own host element.

## Follow the size in JavaScript

Read `ctx.tile.size` for the current value and subscribe to `ctx.tile.size$` for changes. The observable emits the
current size on subscribe and completes when the plugin unmounts, so a plain subscription needs no cleanup:

```ts
import type {TileSize} from '@mndw/sdk';

if (ctx.kind === 'widget') {
  const render = (size: TileSize): void => {
    container.dataset.view = size.widthClass === 'narrow' ? 'stat' : 'list';
    container.dataset.rows = size.heightClass === 'short' ? '3' : '10';
  };

  ctx.tile.size$.subscribe(render);
}
```

Choose JavaScript when the markup changes, as in the example, a stat that becomes a list. Choose CSS when only the
look changes.

### Svelte, Vue and Angular

`@mndw/sdk` has a helper for each framework. They follow `size$` and stop when the component goes away.

In Svelte, `createTileSize(ctx.tile)` returns a store:

```svelte
<script lang="ts">
  import type {WidgetPluginContext} from '@mndw/sdk';
  import {createTileSize} from '@mndw/sdk/svelte';

  const {ctx}: {ctx: WidgetPluginContext} = $props();
  const size = createTileSize(ctx.tile);
</script>

{#if $size.widthClass === 'narrow'}
  <Summary />
{:else}
  <Details />
{/if}
```

In Vue, `useTileSize(ctx)` returns a readonly ref and stops with the component's effect scope:

```vue
<script setup lang="ts">
  import type {WidgetPluginContext} from '@mndw/sdk';
  import {useTileSize} from '@mndw/sdk/vue';

  const {ctx} = defineProps<{ctx: WidgetPluginContext}>();
  const size = useTileSize(ctx);
</script>

<template>
  <Summary v-if="size.widthClass === 'narrow'" />
  <Details v-else />
</template>
```

In Angular, `createTileSizeSignal(tile, destroyRef)` returns a signal and unsubscribes with the `DestroyRef`:

```ts
import {type DestroyRef, type Signal, computed} from '@angular/core';
import type {WidgetPluginContext} from '@mndw/sdk';
import {createTileSizeSignal} from '@mndw/sdk/angular';

export function createIsNarrow(ctx: WidgetPluginContext, destroyRef: DestroyRef): Signal<boolean> {
  const size = createTileSizeSignal(ctx.tile, destroyRef);

  return computed(() => size().widthClass === 'narrow');
}
```

### Running on mndw 0.7

A 0.7 host has no `ctx.tile`, so it has no `size` either. The check for `ctx.tile` that
[the tile header guide](/guides/tile-header) shows covers both. Without it, show the layout you would show on a medium
tile.

## Test a widget at different sizes

`createTestPluginContext` takes the starting size, and `fixture.setTileSize()` changes it. The fixture classifies the
pixels with the same cut-offs as the host (at a 16px root font), updates `ctx.tile.size` and emits on `size$` when
the size really changed. A test needs no browser layout.

```ts
import {createTestPluginContext} from '@mndw/sdk/testing';

const fixture = createTestPluginContext({tile: {size: {width: 300}}});
const classes: string[] = [];

fixture.context.tile.size$.subscribe((size) => classes.push(size.widthClass));
fixture.setTileSize({width: 700});
fixture.setTileSize({layout: 'mobile', width: 340});
fixture.unmount();

if (classes.join() !== 'narrow,wide,narrow') {
  throw new Error('The size classes did not follow the fixture.');
}
```

Without a size, the fixture uses a 480×240px tile in the desktop grid (`medium` and `medium`, 4×4 grid units). The
mobile layout ignores `height` and `grid`. jsdom and happy-dom do not run container queries or layout, so test the
CSS route by setting the `data-mndw-tile-*` attributes yourself and reading `getComputedStyle`, as the example does.

## Moving from `onResize`

`PluginInstance.onResize({w, h})` is deprecated in 0.8. It still works, with the same timing as before, and the host
removes it in the next breaking release. It reports grid units, only on the desktop grid, and only after mount. Use
`ctx.tile.size$` instead: its `grid` field has the same numbers, and it also tells you the pixel size and the layout.

```ts
if (ctx.kind === 'widget') {
  // Before: onResize({w, h}) { container.dataset.size = `${w}x${h}`; }
  ctx.tile.size$.subscribe(({grid}) => {
    if (grid !== null) {
      container.dataset.size = `${grid.w}x${grid.h}`;
    }
  });
}
```

`size$` also emits when only the pixel size changes, for example when the sidebar closes, so apply `grid` only when
it differs from the last one if the work is expensive.

## Example

The [tile-size-widget example](https://github.com/Eralde/mndw/tree/master/plugins/examples/tile-size-widget) draws a
stat, then a list, then a list with a chart as the tile grows. It uses `size.widthClass` for the JavaScript route, and
a container query and a height attribute for the CSS route.
