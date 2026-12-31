# `<mndw-checkbox>`

On a user change, it fires native `input` and `change` events from the host. Read `.checked` and `.indeterminate`;
it also participates in forms with `name`, `value`, `required`, and `invalid`.

mndw's own pages use a checkbox for a choice that waits for a Save or confirm button. A setting that acts at once,
also in a list of options or a filter, is a [`<mndw-switch>`](/ui/switch).

## Examples

### Unchecked and checked

```html demo
<mndw-checkbox name="updates">Receive updates</mndw-checkbox>
<mndw-checkbox name="device" checked>Remember this device</mndw-checkbox>
```

### Disabled

```html demo
<mndw-checkbox checked disabled>Managed by policy</mndw-checkbox>
```

### Invalid

```html demo
<mndw-checkbox required invalid>Accept the terms</mndw-checkbox>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-checkbox size="sm">Small</mndw-checkbox>
  <mndw-checkbox size="md">Medium</mndw-checkbox>
</div>
```

## Reference

`checked`, `indeterminate`, `disabled`, `required`, `invalid`, `name`, and `value` configure the control. `size`
accepts `sm` or `md` and defaults to `md`; it shrinks the box and the label gap without changing the font size. The
checkbox is form-associated through `ElementInternals`; unchecked controls are omitted from `FormData`, while checked
controls submit `value` (default `on`). Form reset restores authored defaults, and a disabled `<fieldset>` disables
the checkbox. `required` participates in native form validation and draws a red asterisk after the text. The asterisk
is hidden from assistive technology and is not part of the accessible name; a label with no text, such as an icon
alone, gets none; `aria-required` tells the control is
required. An unchecked required checkbox is announced as invalid only after the person changed or left it, or the form
was checked (see [required fields](/ui/field#required)). On coarse pointers, each checkbox row grows to the 44 px target
height, so stacked rows do not rely on overlapping hit areas.

The host carries the checkbox role and focus target, so an external `<label for>` works. Slotted content provides its
accessible name. A user action that changes checked or indeterminate state fires `input` then `change`; read both
values from `event.currentTarget`. Programmatic writes emit neither event. Parts are `box`, `mark`, `label`, `text`
(the label and the asterisk together), and `required` (the asterisk).
A caller that must ask first can cancel the change; see [Confirm a change](#confirm-a-change).

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

## Confirm a change

A user change fires a cancelable `mndwbeforechange` event first, before the checkbox flips. It does not bubble. The
event's `checked` is the value the checkbox would take; `event.currentTarget.checked` and `.indeterminate` are still
the old ones. If a listener cancels it, nothing happens: `checked`, `indeterminate` and `aria-checked` stay, and no
`input` or `change` fires. Without a listener the checkbox behaves as before. A disabled checkbox, a programmatic
write, a form reset and a held key repeat fire nothing.

Call `preventDefault()` synchronously, before the first `await`. The checkbox flips, and fires `input` and `change`,
as soon as dispatch returns. A `preventDefault()` after an `await` is too late: it logs a `console.error` and changes
nothing.

**A confirmed change is applied by the caller, and it is programmatic: it fires no `input` and no `change`.** A
`change` listener, including a form's, never sees a confirmed change. Put the action in the confirm path, or drive
`checked` from your own state. This is the main difference from an unconfirmed click, so do not rely on `change` for
anything that must also run after a confirmation. There is no method that applies a change as a user action.

Applying it yourself also means clearing `indeterminate`. A user change clears it; a write to `checked` does not.

```svelte
<script lang="ts">
  import type {MndwBeforeChangeEvent, MndwCheckbox} from '@mndw/ui'

  let deleteData = $state(false)

  // The path with no confirmation: the checkbox has already flipped, so mirror it.
  function onChange(event: Event): void {
    deleteData = (event.currentTarget as MndwCheckbox).checked
  }

  async function onBeforeChange(event: Event): Promise<void> {
    if (!(event as MndwBeforeChangeEvent).checked) {
      return
    }

    event.preventDefault() // synchronous, before the first await

    const box = event.currentTarget as MndwCheckbox // currentTarget is null after dispatch
    const previous = box.checked

    if (!(await overlay.confirm({title: 'Delete the data as well?'}))) {
      return
    }

    if (box.checked !== previous || box.matches(':disabled')) {
      return // the state moved while the dialog was open
    }

    box.indeterminate = false
    deleteData = true // `checked={deleteData}` follows; the dialog's confirm button does the deleting
  }
</script>

<mndw-checkbox checked={deleteData} onmndwbeforechange={onBeforeChange} onchange={onChange}>
  Delete the data too
</mndw-checkbox>
```

When `checked` is driven from state, the state must also follow the changes that need no confirmation (the `onChange`
above), or a later confirmed write is a no-op: Svelte sees no change in `deleteData` and leaves the checkbox where
it is.

With Angular's forms adapter, which listens to `change`, apply a confirmed change through the control and not the
element: `this.control.setValue(false)`, not `el.checked = false`. Otherwise the element and the control disagree.
See the Angular example on the [switch page](/ui/switch#confirm-a-change).

## ARIA

ARIA lives on the host. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label`, `aria-labelledby`, `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set | Work on the host. |
| `role`, `aria-checked`, `aria-disabled`, `aria-required` | Owned: the element writes them on every render. |
| `aria-invalid` | Yours wins (`<mndw-field error>` sets it). The element never writes it on its host; it reports its own answer through `ElementInternals`, which your attribute overrides. |
