# `<mndw-switch>`

The host has `role="switch"`; a user toggle takes effect immediately and fires native `input` and `change` events.
Read `.checked` for its current state. A caller that must ask first can cancel the toggle; see
[Confirm a change](#confirm-a-change).

mndw's own pages use a switch for a setting that acts at once, also in a list of options or a filter. A choice that
waits for a Save or confirm button is a [`<mndw-checkbox>`](/ui/checkbox).

Stacked switches need a real row height and space between rows. On a touch screen the switch has a 44 px tap area, so
rows closer than that make the areas overlap and a finger can hit the neighbor. The page owns the distance between
neighboring switches. In its lists and filters mndw gives each switch a row of `min-height: var(--mndw-target-min)`,
which is zero with a mouse:

```css
.settings-list {
  display: grid;
  gap: var(--mndw-space-2);
}

.settings-row {
  display: flex;
  align-items: center;
  min-height: var(--mndw-target-min);
}
```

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
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-switch size="sm">Small</mndw-switch>
  <mndw-switch size="md">Medium</mndw-switch>
</div>
```

## Reference

`checked` and `value` reflect. `value` defaults to `on` and is the token submitted while the switch is on. `size`
accepts `sm` or `md` and defaults to `md`; it shrinks the track, the thumb, and the label gap without changing the font
size. The shared form properties are `name`, `disabled`, `required`, and `invalid`. Parts are `track`, `thumb`, and
`label`. The standard track is 36 × 20 px with a mouse and 44 × 24 px on a coarse pointer. `size="sm"` stays 30 × 16
px. Both sizes keep a 44 px tap area on touch screens.

A user toggle fires `input` then `change`; read `.checked` from `event.currentTarget`. Programmatic writes emit neither
event. Space and Enter toggle the host. The host carries `role="switch"`, the tab stop, and keyboard handling; the
shadow track and thumb are presentational. `FormData` includes `value` while checked and omits the switch while
unchecked; form reset restores the authored `checked` attribute.

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

`required` is accepted but inert because a switch always holds a value; it draws no asterisk. `invalid` is reflected for styling; it sets
no validity flag or `aria-required`, and `<mndw-field>` owns the `aria-invalid` announcement. The accessible name
comes from an external label or field. Slotted content is rendered in the `label` part, but a wrapping field still
renders its own label.

## Keep a compact switch on touch screens

To keep the switches of a part of your page at their mouse size, set the two tokens on that part or on the switch
itself. The tap area stays 44 px:

```css
.settings-row mndw-switch {
  --mndw-switch-w: 2.25rem;
  --mndw-switch-h: 1.25rem;
}
```

To keep all controls in part of a page at mouse size, set `data-mndw-density="compact"` on that element. This also
removes the 44 px tap areas, so use it only where mouse-sized targets are suitable.

## Confirm a change

A user toggle fires a cancelable `mndwbeforechange` event first, before the switch flips. It does not bubble. The
event's `checked` is the value the switch would take; `event.currentTarget.checked` is still the old one. If a
listener cancels it, nothing happens: the switch keeps its state and `aria-checked`, and no `input` or `change` fires.
Without a listener the switch behaves as before. A disabled switch, a programmatic write, a form reset and a held key
repeat fire nothing.

Call `preventDefault()` synchronously, before the first `await`. The switch flips, and fires `input` and `change`, as
soon as dispatch returns. A `preventDefault()` after an `await` is too late: it logs a `console.error` and changes
nothing.

**A confirmed change is applied by the caller, and it is programmatic: it fires no `input` and no `change`.** Put the
action in the confirm path, or drive `checked` from your own state. A form `change` listener, or any other `change`
listener on the switch, does not see a confirmed change. There is no method that applies a change as a user action.

Keep the element before the first `await` (`currentTarget` is `null` after dispatch), and after the confirmation check
that nothing changed while the dialog was open:

```svelte
<script lang="ts">
  import type {MndwBeforeChangeEvent, MndwSwitch} from '@mndw/ui'

  let enabled = $state(true)

  // The path with no confirmation: the switch has already flipped, so mirror it and run the action.
  function onChange(event: Event): void {
    enabled = (event.currentTarget as MndwSwitch).checked
    void enablePlugin()
  }

  async function onBeforeChange(event: Event): Promise<void> {
    const next = (event as MndwBeforeChangeEvent).checked

    if (next) {
      return // turning on needs no confirmation: the switch flips and `change` fires as usual
    }

    event.preventDefault() // synchronous: the switch stays on, aria-checked stays "true"

    const toggle = event.currentTarget as MndwSwitch
    const previous = toggle.checked

    if (!(await overlay.confirm({title: 'Disable the plugin?', danger: true}))) {
      return // cancel: nothing changed, focus returns to the switch
    }

    if (toggle.checked !== previous || toggle.matches(':disabled')) {
      return // the state moved while the dialog was open
    }

    await disablePlugin() // the action
    enabled = false // `checked={enabled}` follows; the switch flips once, with the real state
  }
</script>

<mndw-switch checked={enabled} onmndwbeforechange={onBeforeChange} onchange={onChange}></mndw-switch>
```

When `checked` is driven from state, the state must also follow the changes that need no confirmation (the `onChange`
above), or a later confirmed write is a no-op: Svelte sees no change in `enabled` and leaves the switch where it is.

Without state to bind, set `toggle.checked = next` after the check. Angular's forms adapter writes to the element from
the `change` event, so a confirmed change goes through the control, not the element:

```ts
import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
import {FormControl, ReactiveFormsModule} from '@angular/forms';
import {type MndwBeforeChangeEvent, type MndwSwitch} from '@mndw/ui';
import {MndwCheckedValueAccessor} from '@mndw/ui-angular/forms';

@Component({
  standalone: true,
  imports: [ReactiveFormsModule, MndwCheckedValueAccessor],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `<mndw-switch [formControl]="active" (mndwbeforechange)="onBeforeChange($event)">Active</mndw-switch>`,
})
export class PluginForm {
  protected readonly active = new FormControl(true);

  declare private confirm: (text: string) => Promise<boolean>; // your dialog
  declare private disablePlugin: () => Promise<void>; // your backend call

  protected async onBeforeChange(event: Event): Promise<void> {
    if ((event as MndwBeforeChangeEvent).checked) {
      return;
    }

    event.preventDefault();

    const previous = this.active.value;

    const toggle = event.currentTarget as MndwSwitch; // currentTarget is null after dispatch

    if (await this.confirm('Disable the plugin?') && this.active.value === previous && !toggle.matches(':disabled')) {
      // Run the action first, as the Svelte example does: if it throws, the switch stays on.
      await this.disablePlugin();

      this.active.setValue(false); // not `el.checked = false`: the control must learn about it
      this.active.markAsDirty(); // `setValue` does not, and an unsaved-changes check reads `dirty`
    }
  }
}
```

The switch keeps focus until the dialog takes it, and gets it back when a dialog that restores focus closes; the switch
does not move focus itself. While the dialog is open the switch still reports the old state.

## ARIA

ARIA lives on the host. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label`, `aria-labelledby`, `aria-describedby`, `aria-keyshortcuts`, `aria-roledescription` and other `aria-*` you set | Work on the host. |
| `role`, `aria-checked`, `aria-disabled` | Owned: the element writes them on every render. |
