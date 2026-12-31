# `<mndw-accordion>`

A container for collapsible blocks. Each `<mndw-accordion-item>` is a real button plus a panel, so the container only
owns the group rules: one open item or several, the chevron side, the size, the outer border, and the focus keys.

By default the accordion reads as a section list: no outer box, a divider between items, a heading-sized title, and a
chevron in its own chip. This keeps it apart from a text field, which is also a box with text in it. Add `bordered` when
the group should sit in a box of its own.

## Examples

### One open item

```html demo
<mndw-accordion>
  <mndw-accordion-item>
    <span slot="title">General</span>
    Device name, language and theme.
  </mndw-accordion-item>
  <mndw-accordion-item>
    <span slot="title">Network</span>
    Address and connection settings.
  </mndw-accordion-item>
  <mndw-accordion-item>
    <span slot="title">Advanced</span>
    Additional options.
  </mndw-accordion-item>
</mndw-accordion>
```

Opening an item closes the one that was open. The item that just opened wins. Only that item reports
`mndwaccordiontoggle`; the siblings that close under it fire nothing of their own.

### With an outer border

`bordered` draws a 1px border with rounded corners around all items and pads the header text off the border. The rows,
title, and chevron stay the same. A nested accordion follows its own `bordered`, not the parent's.

```html demo
<mndw-accordion bordered>
  <mndw-accordion-item>
    <span slot="title">Firewall</span>
    Rules and zones.
  </mndw-accordion-item>
  <mndw-accordion-item>
    <span slot="title">Routing</span>
    Static routes and policies.
  </mndw-accordion-item>
</mndw-accordion>
```

### Several open at once

```html demo
<mndw-accordion multiple chevron="end">
  <mndw-accordion-item open>
    <span slot="title">Plugins</span>
    Installed plugins and their versions.
  </mndw-accordion-item>
  <mndw-accordion-item open>
    <span slot="title">Log</span>
    The last lines of the system log.
  </mndw-accordion-item>
</mndw-accordion>
```

### Actions and an always-visible status

The `actions` slot sits after the title and may hold controls. A click, Enter or Space on them never toggles the item.
The `status` slot stays visible while the item is closed, for messages such as a load failure.

```html demo
<mndw-accordion chevron="end">
  <mndw-accordion-item>
    <span slot="title">Plugin sources</span>
    <span slot="actions"><mndw-button size="sm" variant="ghost">Reload</mndw-button></span>
    <span slot="status">The catalog could not be loaded.</span>
    Add a repository or install a package.
  </mndw-accordion-item>
</mndw-accordion>
```

### Sizes and disabled items

```html demo
<mndw-accordion size="sm">
  <mndw-accordion-item>
    <span slot="title">Compact</span>
    Small control metrics.
  </mndw-accordion-item>
</mndw-accordion>
<mndw-accordion size="md">
  <mndw-accordion-item>
    <span slot="title">Medium</span>
    Medium control metrics, the default.
  </mndw-accordion-item>
  <mndw-accordion-item disabled>
    <span slot="title">Unavailable</span>
    This block is disabled.
  </mndw-accordion-item>
</mndw-accordion>
```

### Reveal an item from code

`open` is a reflected property, so a list can reveal an item without simulating a click. The item opens and reports no
user event; in single mode the accordion closes the other items. Shape the reveal as a state write, not a click.

```svelte
<script lang="ts">
import type {MndwAccordionItem} from '@mndw/ui';

let failed = $state<MndwAccordionItem | null>(null);

function reveal(): void {
  if (failed) {
    failed.open = true;
  }
}
</script>

<button onclick={reveal}>Show failure</button>
<mndw-accordion>
  <mndw-accordion-item bind:this={failed}>
    <span slot="title">Diagnostics</span>
    The upload failed: the manifest is invalid.
  </mndw-accordion-item>
</mndw-accordion>
```

## Reference

`<mndw-accordion>` carries `multiple`, `chevron`, `size`, and `bordered`.

| Attribute | Type | Default | Meaning |
| --- | --- | --- | --- |
| `multiple` | boolean | off | Several items may be open at once. |
| `chevron` | `start` \| `end` | `start` | Which side of the title the chevron sits on. |
| `size` | `sm` \| `md` | `md` | Row height and title size of every item. |
| `bordered` | boolean | off | Draws a border with rounded corners around all items. |

- `multiple` is a boolean and is off by default: opening an item closes the others. In multiple mode every item keeps
  its own state.
- `chevron` is `start` (default) or `end`; an unknown value is drawn as `start`. The chevron follows the title when it
  is at the end. The `actions` slot is always after the title, which puts it before the chevron at the end.
- `size` is `sm` or `md` (default) and applies to every item in the container. `md` rows are 40 px high with a 16 px
  semibold title; `sm` rows are 32 px high with a 14 px semibold title. Both are one step taller than a button of the
  same size, so a header never reads as a field. A `size` on a single `<mndw-accordion-item>` is not supported.
- `bordered` is a boolean and is off by default. It adds the outer border, the corner radius, a surface background, and
  the inline padding of the header, status, and panel. Without it these have no inline padding, so the title lines up
  with the content around the accordion.

`<mndw-accordion-item>` carries `open`, `disabled`, and `heading-level`. `open` starts `false` and may be written from
outside to reveal the item. `disabled` leaves the item visible, closes its trigger to pointer and keyboard input, and
skips it in the group's focus keys. `focus(options?)` moves focus to the trigger, for code that reveals or collapses
the item while its panel held focus.

`heading-level` accepts `1` to `6`. When set, the trigger is wrapped in an element with `role="heading"` and that
`aria-level`, so screen reader users can jump between the blocks. Without it nothing wraps the trigger; values outside
`1`–`6` are ignored. There is no heading text attribute: the title comes from the slot.

Slots:

- `title` is the trigger's text and is required. Put it in an element with `slot="title"`; rich content is supported.
  An item without it renders a button with no accessible name. The `title` attribute is the native tooltip and does
  not fill the slot.
- `actions` follows the title and may hold interactive elements (a switch, a menu button). The controls belong to the
  caller; the item never activates them or re-dispatches their events.
- `status` sits between the header and the panel and is visible while the item is closed. Use it for a failure or a
  warning that must not hide with the panel.
- The default slot is the panel content.

An empty `actions` or `status` slot takes no space: the wrapper is hidden from the slots' assigned nodes, not from the
markup you wrote. Put `slot="actions"` or `slot="status"` on the element you render conditionally, not on an
always-present wrapper: an empty element still counts as content. Content in the panel stays mounted while the item is
closed but is hidden, so it is not focusable. Measure it after the item opens.

Parts: `header`, `heading` (only with `heading-level`), `trigger`, `title`, `actions`, `chevron`, `status`, and
`panel`. `<mndw-accordion>` exposes the host only. Colors, borders, and radii come from the inherited palette tokens,
so both themes work without extra rules. The title font comes from the accordion's `size`; slotted content that sets its
own font keeps it.

Two `open` writes in the same tick (`a.open = true; b.open = true;`) keep the first item, because both land before
either update reports; in single mode write one per tick when the order matters.

### Events

`mndwaccordiontoggle` (`MNDW_ACCORDION_TOGGLE_EVENT`) carries `{open: boolean}`. It fires on the item when the user
toggles it with the trigger or the chevron, and not when code writes `open`. The event does not bubble: listen on the
`<mndw-accordion-item>` itself. A listener on the container hears nothing.

### Keyboard

Enter and Space on a trigger toggle its item through the native button. ArrowDown and ArrowUp move focus between the
enabled triggers of one accordion and wrap at the ends; Home and End jump to the first and last enabled trigger. Keys
pressed inside the `actions` slot, the `status` slot, or the panel are left to their controls. Moving focus never opens
an item. Repeats from a held Enter or Space are consumed, so a held key toggles once. The trigger keeps focus, and
the focus ring is drawn around the chevron chip, because the title has no box of its own.

The chevron rotates while the item is open. With `prefers-reduced-motion: reduce` it changes without animation.
On coarse pointers, the chevron chip is 36 px square with a 20 px icon, inside an invisible 44 px tap area. The row
height and header gap stay unchanged; the chip uses 10 px more header width. With a mouse at default density, or with
`data-mndw-density="compact"`, the chip stays 26 px square with an 18 px icon. Hovering the title or the chevron
darkens the chevron chip. In a `bordered` accordion the chip rests on a darker fill than in the plain one, so it stays
visible on the filled box.

## ARIA

ARIA lives on the inner trigger button and the panel; nothing set on the item host is forwarded. See
[ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Element | Attribute | Behavior |
| --- | --- | --- |
| Trigger | `aria-expanded`, `aria-controls`, `id` | Owned: written by `<mndw-accordion-item>`. |
| Panel | `role="region"`, `aria-labelledby`, `hidden`, `id` | Owned: written by `<mndw-accordion-item>`. |
| Heading wrapper | `role="heading"`, `aria-level` | Owned: present only with `heading-level`, `aria-level` follows it. |

The trigger is an internal native `button`, so it has the button role, takes focus, and toggles with Enter and Space
without a key handler of yours. The panel is labelled by the trigger through generated, stable ids. `<mndw-accordion>`
itself carries no role.
