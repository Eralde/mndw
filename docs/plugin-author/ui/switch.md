# `<mndw-switch>`

The host has `role="switch"`; a user toggle takes effect immediately and fires native `input` and `change` events.
Read `.checked` for its current state.

## Examples

### Off and on

```html demo
<mndw-field label="Automatic updates"><mndw-switch name="updates"></mndw-switch></mndw-field>
<mndw-field label="Dark theme"><mndw-switch name="theme" value="dark" checked></mndw-switch></mndw-field>
```

### Disabled

```html demo
<mndw-field label="Managed setting"><mndw-switch checked disabled></mndw-switch></mndw-field>
```

### Sizes

```html demo
<div class="mndw-toolbar">
  <mndw-switch size="sm">Small</mndw-switch>
  <mndw-switch size="md">Medium</mndw-switch>
</div>
```

## Reference

`checked` and `value` reflect. `value` defaults to `on` and is the token submitted while the switch is on. `size`
accepts `sm` or `md` and defaults to `md`; it shrinks the track, the thumb, and the label gap without changing the font
size. The shared form properties are `name`, `disabled`, `required`, and `invalid`. Parts are `track`, `thumb`, and
`label`.

A user toggle fires `input` then `change`; read `.checked` from `event.currentTarget`. Programmatic writes emit neither
event. Space and Enter toggle the host. The host carries `role="switch"`, the tab stop, and keyboard handling; the
shadow track and thumb are presentational. `FormData` includes `value` while checked and omits the switch while
unchecked; form reset restores the authored `checked` attribute.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

`required` is accepted but inert because a switch always holds a value. `invalid` is reflected for styling; it sets
no validity flag or `aria-required`, and `<mndw-field>` owns the `aria-invalid` announcement. The accessible name
comes from an external label or field. Slotted content is rendered in the `label` part, but a wrapping field still
renders its own label.
