# `<mndw-field>`

Provides a light-DOM label, hint, and error wrapper for a single control.

## Examples

### Label and hint

```html demo
<mndw-field label="Host name" hint="Shown in the device list.">
  <mndw-input name="hostname" placeholder="gateway"></mndw-input>
</mndw-field>
```

### Label and error

```html demo
<mndw-field label="Port" error="Enter a port from 1 to 65535." required>
  <mndw-input type="number" min="1" max="65535" value="0" invalid></mndw-input>
</mndw-field>
```

### Required

```html demo
<form>
  <mndw-field label="Host name" required>
    <mndw-input name="hostname"></mndw-input>
  </mndw-field>
  <mndw-field label="Interface" required>
    <mndw-select name="interface" label="Interface">
      <mndw-option value="isp">Wired</mndw-option>
      <mndw-option value="wifi">Wireless</mndw-option>
    </mndw-select>
  </mndw-field>
  <mndw-checkbox name="terms" required>I accept the terms</mndw-checkbox>
  <p>* — required field</p>
</form>
```

A person sees a red asterisk after the label of each required field and after the text of a required checkbox. A
screen reader does not read the asterisk. It reads "required" for the control, and it does not call an empty required
control invalid while the person has not touched it. The control is announced as invalid only after the person
changed it or left it, or after the form was checked (a click on its submit button, `requestSubmit()`,
`reportValidity()` or `checkValidity()` on the form). A form reset starts over.

`checkValidity()` counts as a check too: a handler that calls it on every `input` event, to enable a Save button,
announces every empty required control at the first key. To ask quietly, read `form.matches(':invalid')`.

When a form has asterisks, write "* — required field" beside it once, so that a sighted person knows what the
asterisk means.

## Reference

Field takes a control as a light-DOM child and wires its labeling. Properties are `label`, `hint`, `error`, and
`required`; empty strings hide their nodes. Field creates its label, hint, and error nodes once and places them around
the control in label, control, hint, error order. The error has `role="alert"` and uses plain danger-colored text.
Field renders into light DOM and exposes no `::part()` hooks; its class names are internal.

The first child that is an `Element` becomes the control; comments, whitespace, and placeholder nodes are skipped.
Replacing it rewires the field. Field generates an `id` if needed, points its label at it, adds hint and error ids to
`aria-describedby`, sets `aria-invalid` while `error` is non-empty, and mirrors `required`. With `required` the label
ends in an asterisk in the danger color (`--mndw-danger`), hidden from assistive technology. Consumer-supplied ids,
description tokens, and prior attribute values are preserved and restored. If a control is not labelable, its
`aria-labelledby` points to the field label.

Input, textarea, select, and slider controls use a danger-colored border when `invalid` or
`aria-invalid="true"` is set. Their keyboard focus indicator also uses the danger color in that state.

The control's own accessible name always wins: this includes non-empty `aria-label`, an external
`aria-labelledby`, a consumer `<label for>` in the same tree, or a control's declared label source. Checkbox slotted
content and select's `label` property are declared sources. Controls with a changing label source dispatch
`mndwlabelchange` (`bubbles` and `composed`) so field can rewire.
