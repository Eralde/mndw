# `<mndw-progress>`

A progress bar with a known value, or an indeterminate bar without one. It is a `role="progressbar"` whose ARIA lives
in `ElementInternals`, so the bar and the announced values cannot drift.

## Examples

### Determinate

```html demo
<mndw-progress value="25" max="100" label="Backup"></mndw-progress>
<mndw-progress value="60" max="100" label="Firmware upload"></mndw-progress>
<mndw-progress value="3" max="4" label="Packages installed"></mndw-progress>
```

### Indeterminate

```html demo
<mndw-progress label="Connecting to the router"></mndw-progress>
```

### With a label

```html demo
<mndw-progress value="40" max="100" label="Uploading firmware"></mndw-progress>
```

## Reference

`value` is a number, `max` defaults to `100`, and `label` is the accessible name. A `value` that is missing or not a
finite number makes the bar indeterminate. `max` falls back to `100` when it is zero, negative, or not finite. A
finite `value` is clamped into `[0, max]`; the authored attribute is left as written.

The element sets `role="progressbar"` and `ariaLabel` through `ElementInternals` and puts no ARIA attributes on the
host. A determinate bar publishes `ariaValueNow` (the clamped value), `ariaValueMin` (`0`), and `ariaValueMax` (the
effective max), and clears `ariaBusy`. An indeterminate bar clears those three values and sets `ariaBusy` to `true`.
Moving between the modes updates the same internals.

The bar is sized from `value / max`, with a short width transition that is disabled under `prefers-reduced-motion`; the
indeterminate slide slows down there instead of stopping. Parts are `track` and `bar`. Styling uses `--mndw-accent`
for the bar and `--mndw-border` for the track. The bar is `--mndw-space-2` (8 px) thick with round ends, thicker than
the scrollbar thumb, so the two do not look alike. In forced-colors mode the track gets a `CanvasText` border and the
bar is drawn in `Highlight`.

## ARIA

ARIA lives on the host, set through `ElementInternals`. See
[ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label`, `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set | Work on the host, and take precedence over the values below. |
| `role`, `aria-valuenow`, `aria-valuemin`, `aria-valuemax`, `aria-busy` | Owned: published through `ElementInternals`, not as host attributes. |
| `aria-label` | The `label` property publishes it. |
