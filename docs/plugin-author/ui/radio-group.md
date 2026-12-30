# `<mndw-radio-group>`

The host has `role="radiogroup"` and manages slotted `<mndw-radio>` choices. A changed selection fires native
`input` and `change` events; read the current string from `.value`. Prefer it over `<mndw-segmented>` when there are
more options, the labels are longer, or the choice belongs to a form field.

## Examples

### Basic group

```html demo
<mndw-radio-group label="Interval" name="interval" value="5">
  <mndw-radio value="1">1 s</mndw-radio>
  <mndw-radio value="5">5 s</mndw-radio>
  <mndw-radio value="10" disabled>10 s</mndw-radio>
</mndw-radio-group>
```

### Horizontal

```html demo
<mndw-radio-group label="Protocol" name="protocol" orientation="horizontal" value="https">
  <mndw-radio value="http">HTTP</mndw-radio>
  <mndw-radio value="https">HTTPS</mndw-radio>
</mndw-radio-group>
```

### Disabled

```html demo
<mndw-radio-group label="Mode" disabled value="auto">
  <mndw-radio value="auto">Automatic</mndw-radio>
  <mndw-radio value="manual">Manual</mndw-radio>
</mndw-radio-group>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-radio-group size="sm" label="Small interval" value="5">
    <mndw-radio value="1">1 s</mndw-radio>
    <mndw-radio value="5">5 s</mndw-radio>
  </mndw-radio-group>
  <mndw-radio-group size="md" label="Medium interval" value="5">
    <mndw-radio value="1">1 s</mndw-radio>
    <mndw-radio value="5">5 s</mndw-radio>
  </mndw-radio-group>
</div>
```

## Reference

The group owns `value`, `label`, `size`, and `orientation`, plus the shared `name`, `disabled`, and `required`.
`size` accepts `sm` or `md` and defaults to `md`. `orientation` accepts `vertical` (the default) or `horizontal`.
`value` is state and does not reflect. Part `group` is the group container. A user activation that changes the
selection fires `input` then `change`; read the current value from `event.currentTarget.value`. Activating the
selected radio fires neither. Programmatic writes emit neither event.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

The group writes `role="radiogroup"`; each radio receives `role="radio"`, `aria-checked`, `aria-disabled`, and a
roving `tabindex`. These attributes are removed from a radio when it leaves the group. The checked radio is the tab
stop, or the first enabled radio if none is checked; the host itself stays outside the Tab order. Arrow keys move
focus and select with wraparound, and skip disabled radios: Down or Right moves forward and Up or Left moves
backward in both orientations. Space and a click select the focused radio. A drag over a radio's text selects the text
and chooses nothing; the text of a disabled radio can be selected too. A disabled group or radio never selects and
never takes focus.

`FormData` submits the selected radio's `value` under `name`, and omits the group while no radio matches. Reset
restores the authored `value` attribute or clears the selection. `required` reports a missing value only while no
radio matches; the group is announced as invalid only after the person changed or left it, or the form was checked
(see [required fields](/ui/field#required)). The group's `label` is its accessible name, and changes emit
`mndwlabelchange` for a wrapping `<mndw-field>`. On coarse pointers, each radio row grows to the 44 px target height,
including in a vertical group, so stacked rows do not rely on overlapping hit areas.

Each `<mndw-radio>` carries required `value` and reflected `disabled`; its slotted text is its label. Parts are
`circle`, `dot`, and `label`. A radio without a value is ignored.

## ARIA

ARIA lives on the host. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label`, `aria-labelledby`, `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set | Work on the host. |
| `role`, `aria-orientation`, `aria-disabled`, `aria-required`; on each radio `role`, `aria-checked`, `aria-disabled`, `tabindex` | Owned: the element writes them on every render. |
| `aria-invalid` | Yours wins (`<mndw-field error>` sets it). The element never writes it on its host; it reports its own answer through `ElementInternals`, which your attribute overrides. |
| `aria-label` | The `label` property writes it unless you set your own. |
