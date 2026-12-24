# tile-size-widget

A vanilla TypeScript widget that shows a stat, a list or a list with a chart, depending on how big its tile is. It
shows both ways to follow the tile size: the JavaScript way (`ctx.tile.size`) and the CSS way (the `mndw-tile`
container and the `data-mndw-tile-*` attributes).

## What it uses

- `ctx.tile.size` for the first render and `ctx.tile.size$` for changes. The host measures the tile before it calls
  `createInstance`, so the first render already has the real size, on the desktop grid and in the mobile layout.
- `size.widthClass` to pick the view: `narrow` draws a stat, `medium` a list, `wide` a list with a chart. The chart
  marks the width cut-offs from `TILE_SIZE_BREAKPOINTS_REM`.
- `size.height === null` and `size.grid === null` in the mobile layout, where the tile grows with its content.
- `@container mndw-tile (width < 30rem)` in `src/index.css` to stack the list rows. Any cut-off works in a container
  query.
- `[data-mndw-tile-height='short']` in `src/index.css` to hide the note on a short tile. A container query cannot see
  the height. `mndw validate` accepts these attributes ahead of the plugin root class.
- `createTestPluginContext` with `tile.size` and `fixture.setTileSize()` to test every size without a browser.
- The texts are English demo text in `i18n/en.json`; the manifest declares no other locale.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/examples/tile-size-widget
pnpm --filter @mndw/example-tile-size-widget test
```

Add the widget from "Add widget" on the dashboard, then drag the tile's corner: the view changes at 22.5rem and
37.5rem, and the note disappears below 12.5rem of height. Narrow the browser below 720px to see the mobile layout.
Validate it with
`pnpm --filter @mndw/cli exec mndw validate ../../plugins/examples/tile-size-widget`.

## Read next

- [Tile size](../../../docs/plugin-author/guides/tile-size.md)
- [Tile header and fit height](../../../docs/plugin-author/guides/tile-header.md)
- [Frontend lifecycle](../../../docs/plugin-author/guides/frontend-lifecycle.md)
- [All examples](../README.md)
