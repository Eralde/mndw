# `<mndw-textarea>`

Wraps a native inner `<textarea>` with row sizing and opt-in `autosize`. It fires native `input` and `change` events;
read the current string from `.value`.

## Examples

### Rows

```html demo
<mndw-field label="Release notes" hint="Markdown is supported.">
  <mndw-textarea name="notes" rows="5" placeholder="Write an update"></mndw-textarea>
</mndw-field>
```

### Autosize

```html demo
<mndw-field label="Message">
  <mndw-textarea autosize value="The height follows this content."></mndw-textarea>
</mndw-field>
```

### Disabled

```html demo
<mndw-field label="Archived notes"><mndw-textarea rows="3" disabled value="Read only"></mndw-textarea></mndw-field>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-textarea style="width: 12rem" size="sm" rows="2" aria-label="Small" placeholder="Small"></mndw-textarea>
  <mndw-textarea style="width: 12rem" size="md" rows="2" aria-label="Medium" placeholder="Medium"></mndw-textarea>
</div>
```

## Reference

The control shares `<mndw-input>`'s forwarding rules, form participation, and commit condition while wrapping a native
`<textarea>` in its shadow root. The shadow root delegates focus. Properties are `size`, `value`, `rows` (default `3`),
`autosize` (default `false`), `readonly`, `maxlength`, and shared `name`, `disabled`, `required`, and `invalid`.
`size` accepts `sm` or `md` and defaults to `md`; it shrinks the inner padding only, leaving the font size and the
row-based height alone. On a touch screen the text is at least `1rem` (iOS Safari zooms the page in on smaller text),
with the same line height and so the same height. Parts are `field` and `textarea`. `value` is state and does not
reflect; the authored attribute remains the form-reset default.

`input` fires on each edit; the inner native event reaches host listeners as a real `InputEvent`. `change` fires from
the host on blur only, when the value differs from its value at focus. Read the current value from
`event.currentTarget.value`. A programmatic write emits no event and resets the commit baseline. Enter inserts a
newline; it does not commit. The host forwards the resolved accessible name, description, and invalid state into the
native textarea; `<mndw-field>` keeps these relationships synchronized. Native constraint validation is mirrored
through `ElementInternals`.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

`autosize` is opt-in because it uses a `ResizeObserver` to recompute height when width changes and text reflows. While
enabled, it drives height from content and drops `rows`; turning it off restores row sizing and clears inline height.

## ARIA

ARIA is forwarded to the inner native control. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-labelledby`, `aria-label` | Name the control, in that order, before an associated `<label>`. |
| `aria-describedby`, `aria-description` | Describe the control; the referenced text is resolved and followed. |
| `aria-invalid` | Wins over the `invalid` property and the validity state. An empty `required` textarea is announced as invalid only after the person changed or left it, or the form was checked; see [required fields](/ui/field#required). |
| `aria-required="true"` | Makes the inner control `required`, like the `required` property. |
| `aria-keyshortcuts`, `aria-roledescription`, `aria-busy` | Copied. |
