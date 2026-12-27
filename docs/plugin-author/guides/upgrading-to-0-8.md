---
prev:
  text: 'Upgrading 0.6 → 0.7'
  link: /guides/upgrading-to-0-7
next:
  text: 'Upgrading 0.8 → 0.9'
  link: /guides/upgrading-to-0-9
---

# Upgrading to 0.8

Version 0.8 adds host-owned page frames and removes shared spinner, status-dot, empty-state, card, and toolbar styles.
Use the new custom elements for loading, status, and empty content; define card and toolbar layout in your own CSS.

Upgrade one version at a time and follow these guides in order: skipping a version may not work.

The breaking changes are:

- [Update the package ranges](#update-package-ranges).
- [Replace shared state styles](#replace-shared-state-styles).
- [Use the host page title](#use-the-host-page-title).
- [Update table row reordering](#update-table-row-reordering).

## Update package ranges

Change `@mndw/sdk` and `@mndw/ui` to `^0.8.0`:

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.7.0",
    "@mndw/ui": "^0.7.0"
  }
}
```

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.8.0",
    "@mndw/ui": "^0.8.0"
  }
}
```

Then reinstall and rebuild. The package versioning guide explains how 0.x package ranges work.

## Replace shared state styles

Replace `.mndw-spinner`, `.mndw-status-dot`, and `.mndw-empty` with `<mndw-spinner>`, `<mndw-status-dot>`, and
`<mndw-empty-state>`. These elements render their visible labels and provide their own accessible roles. The empty
state's heading is set with `heading`, not `title`: `title` would also show a browser tooltip.

```html
<mndw-spinner label="Loading packages"></mndw-spinner>
<mndw-status-dot state="success" label="Connected"></mndw-status-dot>
<mndw-empty-state icon="layout-dashboard" heading="No widgets yet" text="Add a plugin to get started.">
  <mndw-button slot="action">Browse plugins</mndw-button>
</mndw-empty-state>
```

`<mndw-spinner>` announces itself: remove your own `role="status"` wrapper and text around the old spinner, or it is
read twice.

`<mndw-status-dot>` shows its label: remove the text you placed next to the old dot, or put `aria-hidden="true"` on the
element if the text must stay where it is.

The elements work directly in Svelte, Vue, Angular, and plain HTML templates. For card and toolbar layout, replace
`.mndw-card` and `.mndw-toolbar` with your own CSS.

## Use the host page title

The host now draws the page title in its page frame. Remove a page plugin's own top-level `<h1>` to avoid showing two
titles. If your plugin draws its own full-page layout and header, set `"frame": false` in its page manifest; the host
keeps a visually hidden `h1` for screen readers. The [page header guide](/guides/page-header) covers the page title,
actions and header slots.

## Update tile and page actions

`TileAction.icon` is optional. Leave it out to draw a text button, or combine it with `showLabel: true` to show both
icon and text. `danger: true` marks a destructive action. Code that reads `icon` as a string needs a fallback, for
example `testCtx.tile.actions[0]?.icon ?? ''`.

One change is only a deprecation: `setTileTitle` still works;
[set the tile title with `ctx.tile`](#set-the-tile-title-with-ctx-tile) when you are ready.

## Set the tile title with `ctx.tile`

A widget's context now has `ctx.tile`, the controls for its host-drawn tile header. Set the translated title with
`ctx.tile.setTitle(title)` instead of `ctx.setTileTitle(title)`:

```ts
import type {PluginContext} from '@mndw/sdk';

export function updateTileTitle(ctx: PluginContext): void {
  if (ctx.kind === 'widget') {
    // Before: ctx.setTileTitle(ctx.i18n.t('title'));
    ctx.tile.setTitle(ctx.i18n.t('title'));
  }
}
```

`setTileTitle` is deprecated but still works in 0.8, so a plugin that keeps calling it needs no change to run. Plugins
made with `mndw create` from 0.8 on use `ctx.tile.setTitle`. A plugin build that must also run on mndw 0.7 has no
`ctx.tile`; the [tile header guide](/guides/tile-header) shows how to check for it.

## Read the tile size with `ctx.tile.size`

A widget can now read the size of its tile in pixels, in the desktop grid and in the mobile layout, from
`ctx.tile.size` and `ctx.tile.size$`, and style it with the `mndw-tile` container. The [tile size guide](/guides/tile-size)
has the classes, the cut-offs and the examples.

`PluginInstance.onResize` is deprecated. It keeps working in 0.8 with the same timing, and the next breaking release
removes it. Replace it with `ctx.tile.size$`, whose `grid` field carries the same numbers:

```ts
import type {PluginContext} from '@mndw/sdk';

export function followGridSize(ctx: PluginContext, container: HTMLElement): void {
  if (ctx.kind === 'widget') {
    // Before: onResize({w, h}) { container.dataset.size = `${w}x${h}`; }
    ctx.tile.size$.subscribe(({grid}) => {
      container.dataset.size = grid === null ? 'mobile' : `${grid.w}x${grid.h}`;
    });
  }
}
```

A plugin build that must also run on mndw 0.7 has no `ctx.tile`, so it keeps `onResize` there. The
[tile header guide](/guides/tile-header) shows the `'tile' in ctx` check.

## Update table row reordering

For `<mndw-table reorderable>`, an arrow key on the handle no longer moves a row immediately. Focus the handle and
press Space or Enter to pick the row up, use the arrows to choose a place, then press Space or Enter to drop it.
Escape cancels. Pointer dragging uses the same `mndwrowreorder` event. Keep writing the requested order back to
`table.rows` in the event handler. Set `reorder-buttons` to show Move up and Move down buttons for users who prefer
single-action controls. The handle's accessible name changed from `Select {rowName}` (the checkbox's name) to
`Reorder {rowName}`. The Russian moved announcement also changed from `{rowName} перемещена на позицию {pos} из
{total}` to `{label}: позиция {pos} из {total}`.

## What else is new

`<mndw-empty-state>` supports optional icons, heading levels 2–4, compact spacing, optional text, and an action slot.
`<mndw-spinner>` and `<mndw-status-dot>` use localized default labels when their labels are omitted.
