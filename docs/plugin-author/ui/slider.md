# `<mndw-slider>`

The host has `role="slider"` and handles numeric range input by keyboard and pointer. It fires native `input` and
`change` events; read the current number from `.value`.

## Examples

### Default range

```html demo
<mndw-field label="Volume"><mndw-slider value="40"></mndw-slider></mndw-field>
```

### Custom range

<script setup lang="ts">
import {mount} from '../.vitepress/theme/ui-demos/slider.js';
</script>

<UiScriptDemo :mount="mount" />

<<< ../.vitepress/theme/ui-demos/slider.ts

### Disabled

```html demo
<mndw-field label="Managed power"><mndw-slider min="0" max="100" value="65" disabled></mndw-slider></mndw-field>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-slider style="width: 12rem" size="sm" value="40" aria-label="Small volume"></mndw-slider>
  <mndw-slider style="width: 12rem" size="md" value="40" aria-label="Medium volume"></mndw-slider>
</div>
```

## Reference

Properties are `size`, numeric `value`, `min`, `max`, and `step` (defaults `0`, `100`, and `1`, with `value` defaulting
to `min`), `valueFormatter(value)`, and shared `name`, `disabled`, `required`, and `invalid`. `size` accepts `sm` or
`md` and defaults to `md`; `sm` shortens the row and shrinks the track and thumb together. `valueFormatter` is a
property-only callback. Parts are `track`, `fill`, `thumb`, and `output`. `min`, `max`, and `step` reflect; `value` does
not and its attribute remains the form-reset default. On coarse pointers, the thumb keeps its visual size and receives
an invisible 44 px hit area. The empty track is `--mndw-border`, which keeps about 3:1 contrast on a plain, raised, or
hovered surface in both themes; on hover it shifts toward `--mndw-text` and stays above 3:1.

`value` is numeric end to end. Writes clamp into range and snap to the step grid measured from `min`. `input` fires
on each pointer move or keystroke that changes the value. `change` commits once on pointer up/cancel when the value
changed since pointer down; keyboard changes commit on the same keystroke. Read the number from
`event.currentTarget.value`. Programmatic writes emit neither event. `FormData` always includes the slider's `name`,
because the slider always has a value.

An empty or non-numeric `value` becomes `min`. A native range input resets to the middle of its range instead. When
an Angular nullable control resets, the slider shows `min` while the control value remains `null` until the user moves
the slider.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

Arrow keys step, PageUp and PageDown jump a tenth of the range (at least one step), and Home and End go to `min` and
`max`. `required` is accepted but inert because the slider always holds a value. Range and step validity flags are
normally clear because writes are normalized; they can expose contradictory configuration such as `min` above
`max`. The output part and `aria-valuetext` both use `valueFormatter(value)` when set, otherwise `String(value)`. If
the formatter throws or returns a non-string, the slider falls back to `String(value)`. The accessible name comes from
an external `<label for>` or `<mndw-field>`.

## ARIA

ARIA lives on the host. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label`, `aria-labelledby`, `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set | Work on the host. |
| `role`, `aria-valuenow`, `aria-valuemin`, `aria-valuemax`, `aria-orientation`, `aria-disabled`, and `aria-valuetext` with a `valueFormatter` | Owned: the element writes them on every render. |
