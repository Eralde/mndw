# `<mndw-segmented>`

The host has `role="radiogroup"` and manages slotted `<mndw-segment>` choices. A changed selection fires native
`input` and `change` events; read the current string from `.value`.

## Examples

### Three choices

```html demo
<mndw-segmented label="Range" name="range" value="day">
  <mndw-segment value="day">Day</mndw-segment>
  <mndw-segment value="week">Week</mndw-segment>
  <mndw-segment value="month">Month</mndw-segment>
</mndw-segmented>
```

### Disabled choice

```html demo
<mndw-segmented label="Range" value="day">
  <mndw-segment value="day">Day</mndw-segment>
  <mndw-segment value="week">Week</mndw-segment>
  <mndw-segment value="month" disabled>Month</mndw-segment>
</mndw-segmented>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-segmented size="sm" label="Small range" value="day">
    <mndw-segment value="day">Day</mndw-segment>
    <mndw-segment value="week">Week</mndw-segment>
  </mndw-segmented>
  <mndw-segmented size="md" label="Medium range" value="day">
    <mndw-segment value="day">Day</mndw-segment>
    <mndw-segment value="week">Week</mndw-segment>
  </mndw-segmented>
</div>
```

### Grid layout

Set `layout="grid"` when the control should fill its available width. The grid has two equal columns and places
choices in row order, so four choices make a 2×2 grid; with an odd number, the final choice occupies the left cell of
the last row. Segment labels wrap when needed. The default `layout="row"` keeps the compact inline layout.

```html demo
<mndw-segmented layout="grid" label="Plugin state" value="all">
  <mndw-segment value="all">All</mndw-segment>
  <mndw-segment value="enabled">Enabled</mndw-segment>
  <mndw-segment value="disabled">Disabled</mndw-segment>
  <mndw-segment value="attention">Needs attention</mndw-segment>
</mndw-segmented>
```

## Reference

The group owns `value`, `label`, `size`, `layout`, and shared `name`, `disabled`, `required`, and `invalid`. `size`
accepts `sm` or `md` and defaults to `md`; `layout` accepts `row` or `grid` and defaults to `row`. `value` is state and
does not reflect. Part `group` is the segmented container. A user activation that changes the selection fires `input` then
`change`; read the current value from `event.currentTarget.value`. Activating the selected choice fires neither.
Programmatic writes emit neither event. Each `<mndw-segment>` carries required `value` and `disabled`, both reflected,
and exposes part `segment`; a segment without a value is ignored.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

The group writes `role="radiogroup"`; each segment receives `role="radio"`, `aria-checked`, `aria-disabled`, and a
roving `tabindex`. These attributes are removed from a segment when it leaves the group. The checked segment is the
tab stop, or the first enabled segment if none is checked; the host itself stays outside the Tab order. Arrow keys move and
select with wraparound; Home and End jump to the first and last enabled choice. Space and Enter select the focused
segment, skipping disabled choices.

On touch-sized density, each segment is at least 44 px high and the group's border and padding sit outside it. This
applies to both row and `layout="grid"` layouts, including `size="sm"`. With a mouse, segment heights retain their
current control height minus the group's border and padding.

Nothing selected is a valid initial state. `FormData` omits the group, and `required` reports a missing value only
while no segment matches; the group is announced as invalid only after the person changed or left it, or the form was
checked (see [required fields](/ui/field#required)). Reset restores the authored `value` attribute or clears
selection. The group's `label` is its accessible name, and changes emit `mndwlabelchange` for a wrapping
`<mndw-field>`.

## ARIA

ARIA lives on the host. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label`, `aria-labelledby`, `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set | Work on the host. |
| `role`, `aria-orientation`, `aria-disabled`, `aria-required`; on each segment `role`, `aria-checked`, `aria-disabled`, `tabindex` | Owned: the element writes them on every render. |
| `aria-invalid` | Yours wins. The element never writes it on its host; it reports its own answer through `ElementInternals`, which your attribute overrides (`<mndw-field error>` sets it). |
| `aria-label` | The `label` property writes it unless you set your own. |
