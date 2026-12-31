# `<mndw-input>`

Wraps a native inner `<input>` with delegated focus. It fires native `input` and `change` events; read the current
string from `.value`.

## Examples

### Empty with a placeholder

```html demo
<mndw-field label="Network name"><mndw-input placeholder="Enter a name"></mndw-input></mndw-field>
```

### Filled

```html demo
<mndw-field label="Address"><mndw-input value="192.168.1.1"></mndw-input></mndw-field>
```

### Disabled

```html demo
<mndw-field label="Device ID"><mndw-input value="router-01" disabled></mndw-input></mndw-field>
```

### Invalid

```html demo
<mndw-field label="Port" error="Enter a port from 1 to 65535.">
  <mndw-input type="number" min="1" max="65535" value="0" invalid></mndw-input>
</mndw-field>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-input style="width: 12rem" size="sm" aria-label="Small input" placeholder="Small"></mndw-input>
  <mndw-input style="width: 12rem" size="md" aria-label="Medium input" placeholder="Medium"></mndw-input>
</div>
```

## Reference

The host owns form participation. A real native `<input>` in the shadow root owns editing, caret, selection, IME, and
masking; the shadow root delegates focus, so a `<label for>` click or `.focus()` reaches it.

`size` accepts `sm` or `md` and defaults to `md`. On a touch screen the text in the field is at least `1rem`, because
iOS Safari zooms the page in when a field with smaller text takes focus; larger text set on the element stays, and the
height of the field does not change. Properties are `value`, `type` (`text`, `password`, `search`, `number`, or `url`; default `text`, with other values
falling back to `text`), `placeholder`,
`readonly`, `min`, `max`, `step`, `maxlength`, `autocomplete`, and shared `name`, `disabled`, `required`, and
`invalid`. `value` is state and does not reflect; its authored attribute remains the form-reset default. Parts are
`field`, `input`, `prefix`, and `suffix`; the last two are adornment slots.

`input` fires for each edit; the inner native event reaches host listeners as a real `InputEvent`. `change` fires from
the host on blur or Enter only when the value differs from the value at focus; Enter resets that baseline so blur does
not send a duplicate event. Read the current value from `event.currentTarget.value`. A programmatic write emits no
event and replaces the baseline.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

Validation delegates to the platform: `type`, `required`, `min`, `max`, `step`, and `maxlength` configure the native
input, and the host mirrors its validity and validation message through `ElementInternals`. An empty `required` input
is announced as invalid only after the person changed it or left it, or the form was checked; a value that is wrong
for another reason, such as a number the page set out of range, is announced at once. See
[required fields](/ui/field#required).

The host keeps its attributes while forwarding the resolved accessible name, description, and invalid state into the
shadow input. Name resolution uses `aria-labelledby`, then `aria-label`, then associated label text; descriptions map
to `aria-description`. Text under `aria-hidden` is excluded. Referenced text edits and host ARIA changes trigger
resolution again. If a `<label for>` is inserted, removed, or re-pointed after mount, call
`refreshAccessibleName()`; `<mndw-field>` handles that update for its control.

## ARIA

ARIA is forwarded to the inner native control. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-labelledby`, `aria-label` | Name the control, in that order, before an associated `<label>`. |
| `aria-describedby`, `aria-description` | Describe the control; the referenced text is resolved and followed. |
| `aria-invalid` | Wins over the `invalid` property and the validity state. |
| `aria-required="true"` | Makes the inner control `required`, like the `required` property. |
| `aria-keyshortcuts`, `aria-roledescription`, `aria-busy` | Copied. |
