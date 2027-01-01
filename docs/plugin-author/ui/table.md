# `<mndw-table>`

The table lists six connected clients. Its viewport owns horizontal scrolling on narrow screens.

## Examples

<script setup lang="ts">
import {mountSorting, mountVirtualization, mountVisibility} from '../.vitepress/theme/ui-demos/table.js';
</script>

### Sorting

The two-way arrow marks sortable columns; Name and Traffic are sortable, Traffic starts descending, and clicking a
sortable header sorts then reverses it.

<UiScriptDemo :mount="mountSorting" />

### Column visibility

The gear button in the toolbar above the table opens the column menu and stays visible while the table scrolls
sideways; IP address, MAC address, and Traffic (MB) can be hidden, while Name stays visible.

<UiScriptDemo :mount="mountVisibility" />

### Virtualization

This table holds 5,000 log events, but it keeps only the rows near the viewport in the page; the counter below it shows
how many. Scroll the table, or type a row number and select Jump to row: the table scrolls that row to the center.

<UiScriptDemo :mount="mountVirtualization" />

Only these lines are specific to virtualization. The height limit is the one requirement. The viewport is inside the
table's shadow root, so a `height` on `<mndw-table>` does not reach it; limit it with `::part(viewport)`.

```css
mndw-table::part(viewport) {
  max-height: 20rem;
}
```

```ts
import {type Column, type MndwTable} from '@mndw/ui';

interface EventRow {
  id: string;
  time: string;
  message: string;
}

declare const columns: Column<EventRow>[];
declare const rows: EventRow[];

const table = document.createElement('mndw-table') as MndwTable<EventRow>;

table.rowKey = 'id';
table.columns = columns;
table.rows = rows;
table.virtual = true;
table.estimatedRowHeight = 41; // optional: the expected row height in pixels
table.overscan = 400; // optional: pixels rendered beyond each edge of the viewport
container.append(table);

table.scrollToRow('event-2500', {align: 'center'});
```

<<< ../.vitepress/theme/ui-demos/table.ts

## Reference

Assign `columns`, `rows`, and `rowKey` as properties. Build columns with the curried `column<Row>()` helper. A
column defines its `id`, `label`, `accessor`, and optional `sortable`, `kind`, alignment, `width`, `sticky`, and
`nowrap`. Built-in kinds are `text`, `number`, `badge`, and non-interactive `boolean`. A `badge` cell uses caption text
with a tone-colored dot and no box; `neutral` uses a gray dot. Replace `rows` with a new array reference when data
changes. Complex values (`columns`, `rows`, `rowKey`, `selected`, `sort`, `hiddenColumns`,
`rowLabel`, and `labels`) are property-only. Boolean attributes include `reorderable` and `reorder-buttons`.
String and enum attributes are `row-key` (string form only), `sort-mode`, `empty-label`, `caption`,
`column-menu-panel-class`, `layout`, `min-width`, `sticky-header`, and `activate-on` (`none` or `row`, default
`none`).

Use `caption` for a visible table caption. When a table has no visible caption, set `label` to give its inner
`<table>` an accessible name. If both are set, the caption names the table and `label` is omitted.

`rowKey` is required and resolves to a non-empty string for each row, using a field name or function. Empty or
duplicate keys and duplicate column ids drop offending rows or columns, show the `error` part with `role="alert"`,
and emit `mndwerror` once per changed set of violations. Sorting and selection are controlled: render `sort` and
`selected`, listen for `mndwsortchange` and `mndwselectionchange`, then write the event values back. The table also
emits `mndwrowreorder`, `mndwcolumnvisibilitychange`, and `mndwerror`; these events bubble and cross shadow
boundaries. Selection includes checkboxes and select-all. Row reordering is controlled: listen for
`mndwrowreorder` and write the requested order to `rows`. Drag with the handle, or focus it and press Space or Enter
to pick the row up; arrow keys choose a place, Space or Enter drops it, and Escape cancels. An arrow key by itself no
longer moves a row. One event fires per completed move; dropping the row in its current place emits no event. An
expanded row moves together with its detail row. The drag copy shows DOM-backed cell content; content drawn from a
cell property, such as a sparkline, is empty in the copy while the real row stays dimmed. Set `reorder-buttons` to add
labeled Move up and Move down buttons beside each handle. On coarse pointers, sortable header buttons fill their cells
and the header row grows to `--mndw-target-min`. Data rows grow to 44 px only when selection, expansion, or a drag
handle is present; plain tables keep their density. Set `data-mndw-density="touch"` to force larger table controls
on fine pointers, or `"compact"` to opt out on coarse pointers.

A column's `align` places its heading and its values at the same edge. In an `end` column the sort arrow stands before
the label, so the label ends where the values end; in a `center` column the label, not label and arrow together, stays
over the middle of the values.

Set `activate-on="row"` to make body rows activatable: a primary-button click on a row outside its controls emits
`mndwrowactivate` with `{key}`, and rows show a pointer cursor. The click is ignored when text is selected after it
or when the pointer moved 4 px or more since the press. Buttons, links, inputs, `mndw-checkbox` elements, drag
handles, and elements marked `data-no-activate` or `data-no-expand` do not activate the row; header and detail rows
never emit the event. The default `none` emits nothing, and expandable rows keep their `expand-on` behavior. Rows are
not focusable and activation comes only from pointer clicks, so also put a button for the same action in a cell so
keyboard users can reach it.

Tab walks through the controls in the cells in row order, after the column menu trigger. In Chromium the
scrolling area of the table is not a Tab stop of its own. A table with no focusable control in its cells that
scrolls becomes a Tab stop so the arrow keys can scroll it, in the browsers that make scrollable areas
keyboard-focusable (Chrome and Edge from 130, Firefox); Safari does not make a control-less scroller focusable.

Column visibility is controlled when `hiddenColumns` is defined, including when set to an empty array. Listen for
`mndwcolumnvisibilitychange` and write its `hidden` list back to `hiddenColumns`. When `hiddenColumns` is `undefined`,
the built-in menu owns visibility state and emits the same event as a notification. The menu opens portaled
`<mndw-column-menu>`; set `columnMenu` to `false` to hide its trigger. Since its panel is portaled, style it with the
global class named by `column-menu-panel-class`, not `::part()` selectors. On coarse pointers, menu options are at
least 44 px high.

Expandable rows use `expandable`, `expandOn`, and `expandedRenderer`. Set `toggleCell` to `leading` or `trailing`, or
`toggleAfterColumn` to place the chevron beside a visible column. Column `width` applies to header and body cells;
selection and expand utility columns stay narrow. `Column.sticky: 'start'` pins a contiguous leading run of visible
data columns, and each pinned column needs a width. A non-leading or widthless sticky column stays unpinned, sets
`data-mndw-sticky-inactive="not-leading"` or `"missing-width"`, and emits one development warning. Selection, drag,
and expand utility columns pin before the data columns. Offsets use logical inline properties for RTL; pinned cells
assume a `--mndw-surface` background. With `reorderable`, the pinned drag column is `2.5rem` wide, or `7.5rem` when
`reorder-buttons` is set. `Column.nowrap: true` prevents wrapping. `layout="auto"` uses `table-layout: auto` and
`width: max-content` for content sizing and horizontal scroll; virtualization keeps fixed layout and sets
`data-mndw-layout-inactive="virtual"`. `min-width` applies to the table and can force overflow. `sticky-header` makes
the header sticky; with pinned columns, the top-left cell sticks on both axes.

The table never unpins a column because of its width. When the pinned run (including the selection, drag, and expand
columns) is wider than half of the visible table, it prints one console warning per table instance and set of pinned
columns, not one per resize. The warning names the table (`label`, `caption`, or `id`), each pinned column with its
width, and the total against the visible width. It checks `px`, `rem`, and `em` widths (`rem` and `em` count as 16 px)
and stays silent for `%`, `calc()`, and other units. On a narrow screen, choose the columns yourself: observe the width
of the element that holds the table with a `ResizeObserver`, and below your breakpoint pass a compact column set
without `sticky` and with narrow `width` values (for example only the name and one number column) instead of the wide
set.

The table exposes parts `toolbar`, `viewport`, `table`, `caption`, `header`, `header-cell`, `sort-indicator`, `row`,
`cell`, `select-cell`, `select-all`, `drag-handle`, `reorder-move`, `column-menu-trigger`, `empty`, and `error`. The
viewport also has class `mndw-table-viewport` and is the only horizontal scroll owner. Keep controls in a light-DOM
sibling region named `mndw-table-controls`; the class and part are stable hooks for host and framework consumers.

Every row, the last one included, has a bottom border. When you draw your own border around the viewport
(`mndw-table::part(viewport) { border: ... }`), set `--mndw-table-last-row-border: 0` on the table so the last row's
line does not sit next to the viewport's and read as a double line.

Rich cells use a `CellRenderer` with `mount`, `update`, and `destroy`, supplied through `column.renderer`. Renderers
mount into parked light-DOM nodes so plugin cell styles apply. The `@mndw/ui-svelte`, `@mndw/ui-vue`, and
`@mndw/ui-angular` adapters render on mount/update and unmount on destroy. Host startup registers `@mndw/ui` before
plugins mount, so adapters do not wait for `customElements.whenDefined()`. Component-local state survives an `update`
while the cell keeps the same row key and column; the adapter passes the replacement row and value to the existing
component instance.

#### Dynamic virtualization

Set `virtual` to render only the rows near the viewport. Sorting, selection, expansion, and `scrollToRow()` still work
over all rows. Two optional settings tune it: `estimatedRowHeight` (attribute `estimated-row-height`, default `49`)
is the row height in pixels the table assumes until it has measured real rows, and `overscan` (default `400`) is how
many pixels of rows it renders beyond each edge of the viewport. After four measured rows, the average measured height
replaces the estimate. `overscan={0}` is valid; an invalid value falls back to the default without a row error.

The one requirement is a bounded viewport height. Without it the viewport grows to fit every row, and virtualization
saves nothing. Limit the viewport with `mndw-table::part(viewport) { max-height: ... }`; a height on the element itself
does not reach the viewport. The viewport owns scrolling, sets `overflow-anchor: none` and instant internal movement,
and draws the shared scrollbar (the browser's own bar on touch screens and in forced colors). Rows above and below the
window are replaced by spacer rows, and the table measures each rendered `<tr>` with a `ResizeObserver` and corrects the
scroll position, so rows of different heights do not make the content jump.

Cell renderers outside the window are destroyed and mounted again when their rows return. The table keys renderers by
row key and column, so one cell node is never reused for another row. State that must survive while a row is
offscreen belongs in your own code, not in the cell.

`scrollToRow(key, {align})` takes `start`, `center`, `end`, or `nearest` (default). It returns `false` when no row has
that key. For a row far from the window it scrolls to an estimate first, then corrects after measuring. When the header
cells are sticky (`sticky-header`, or `position: sticky` on `::part(header-cell)`), the row is aligned in the part of
the viewport below the header, never under it.

`virtual && reorderable` falls back to full rendering with `data-mndw-virtual-inactive="reorderable"`; missing
`ResizeObserver` reports `resize-observer-unavailable`. Both fallbacks keep logical table behavior.
