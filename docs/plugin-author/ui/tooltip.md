# `<mndw-tooltip>`

Describes its first slotted trigger on hover and focus. It is not form-associated.

## Examples

### On a button

```html demo
<mndw-tooltip text="Restarts the device immediately" placement="bottom">
  <mndw-button variant="danger">Restart</mndw-button>
</mndw-tooltip>
```

### On an icon

```html demo
<mndw-tooltip text="Refresh status" placement="right">
  <mndw-button variant="ghost" aria-label="Refresh status">
    <mndw-icon name="refresh-cw"></mndw-icon>
  </mndw-button>
</mndw-tooltip>
```

## Custom fixed-position bubbles

`<mndw-tooltip>` owns plain-text hover and focus behavior. A bubble with rich content that you position yourself can use
`computeTooltipCoords()` for the same geometry:

```ts
import {computeTooltipCoords} from '@mndw/ui';

function positionBubble(trigger: HTMLElement, bubble: HTMLElement): void {
  const rect = bubble.getBoundingClientRect();
  const coords = computeTooltipCoords(
    trigger.getBoundingClientRect(),
    {width: rect.width, height: rect.height},
    'bottom',
    {width: window.innerWidth, height: window.innerHeight},
  );

  bubble.style.left = `${coords.left}px`;
  bubble.style.top = `${coords.top}px`;
  bubble.dataset.placement = coords.placement;
}
```

The function centers the bubble on the requested side, flips when that side is clipped, clamps the cross axis into the
viewport, and returns the settled `placement`. The default gap and viewport padding are 8 px.

## Reference

Properties are `text`, `placement` (`top`, `bottom`, `left`, or `right`; default `top`), `delay` (milliseconds
before showing; default `500`), and `hideDelay` (`hide-delay` attribute; milliseconds between the pointer leaving
the trigger-and-bubble hover region and the close; default `300`). The component exposes part `tooltip`.

The first assigned element in the default slot is the trigger; additional elements are ignored and warned about once.
It shows after the delay on hover or focus, and hides after the hide delay once the pointer leaves both the trigger
and the bubble, on blur (unless the pointer is still in the hover region), or immediately on Escape. Escape is not
consumed. Empty `text` renders no tooltip role or description.

The trigger and the bubble form one hover region: moving the pointer across the gap between them does not close the
tooltip, leaving both starts the hide-delay countdown, and re-entering either within the delay cancels the close, so
there is no flicker while crossing. The open bubble takes pointer events and its text can be selected and copied
with the mouse; starting a selection or dragging it does not close the tooltip, even if the pointer briefly leaves
the bubble.

`hide-delay` is reflected like `delay`; negative values are treated as `0`, and a removed or non-numeric attribute
falls back to the default. With `0` the tooltip closes as soon as the pointer leaves both, so the bubble stays
hoverable only if the pointer reaches it without an intermediate pause. The default `300` ms keeps the 8px gap
between the trigger and the bubble crossable at very slow pointer speeds: the gap alone needs only ~70 ms at
2px per frame, and the remaining budget absorbs angled paths across the gap, sub-frame movement, and pointer
jitter, while still closing promptly once the pointer has really left the region.

The host has no role and carries the id. A reference cannot cross into the bubble's shadow root, and the host
cannot be the target because the trigger sits inside it, so the component keeps a hidden `<span role="tooltip">` child
of the host (`slot="mndw-tooltip-description"`, id `<host id>-description`) holding exactly the `text`, and adds that id
to the trigger's `aria-describedby`. A screen reader reads the text alone, not the trigger's name followed by the text. The
span is never drawn and is not the trigger, so `<mndw-tooltip>` still takes the first element of its default slot;
it is created while `text` is non-empty, recreated if a framework replaces the host's children, and removed when
`text` empties or the tooltip is disconnected. Leave it alone. The
component preserves consumer tokens, and removes only its own token when disconnected or when the text, trigger, or
id changes. It rewires if a consumer updates `aria-describedby`, including when a consumer rewrites that attribute
while the tooltip is connected.

When the tooltip text is the same as the trigger's accessible name (an icon button whose `aria-label` and tooltip are
both "Settings"), the trigger gets no `aria-describedby` from the tooltip, so a screen reader says the name once. The
bubble still shows. The match is exact (case included) after trimming and collapsing whitespace, against a name read
from the DOM in this order: `aria-labelledby` (only when every id resolves inside the trigger), `aria-label`, then the
trigger's visible text content (without `aria-hidden`, `hidden` or CSS-hidden parts; a descendant's `aria-label`
stands for that descendant). The skip assumes the name comes from `aria-label`, an `aria-labelledby` target inside the
trigger, or visible content. A trigger with a `<label>` (`<label for>`, a wrapping label, or a `label[for]` in a
custom element's root) or an `aria-labelledby` target outside the trigger is still described. A trigger whose label
text is hidden by CSS needs an `aria-label` (it needs one anyway to have a name); the check leaves out hidden text
when it runs, but a stylesheet or media-query change does not rerun it. Other name sources (`title`, `alt`, an input's
`value`, a name set inside another element's shadow root) are not read. The check reruns when the tooltip's `text`,
the trigger's `aria-label`, `aria-labelledby`, `aria-hidden`, `hidden` or content change.

The closed bubble is invisible, takes no pointer events, and stays rendered, because it is measured when it opens;
setting `display: none` or `hidden` on it would break the placement. The bubble is `aria-hidden="true"` whether it is
open or closed: the description span is what a screen reader reads, so the bubble would only repeat it in browse mode,
and its text would join the name of an ancestor that takes its name from content (a link or a `<label>` around the
tooltip). Positioning uses the same
shared coordinate logic as select: it centers on the requested side, flips when clipped, clamps into the viewport,
and reports the settled side through `data-placement`.

## Never put `aria-hidden` on the tooltip

The trigger is a child of `<mndw-tooltip>`, so `aria-hidden="true"` on the tooltip hides the wrapped control from
assistive technology too: the control disappears from the accessibility tree and from keyboard navigation in screen
readers. To avoid a hint that repeats the control's name, do nothing: the tooltip already skips the description in that
case. To hide a decorative icon, put `aria-hidden` on the icon itself.

## ARIA

The role sits on the description span, not on the host: the host wraps an interactive trigger, and a `tooltip` that
contains a button is not what the ARIA tooltip pattern describes. See
[ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `role="tooltip"` | On the description span, which exists while `text` is non-empty. The host has no role. |
| `aria-hidden="true"` | On the bubble, always. Do not set it on the tooltip itself, see [Never put `aria-hidden` on the tooltip](#never-put-aria-hidden-on-the-tooltip). |
| `id` | Yours if you set one; otherwise generated once and kept. |
| `aria-describedby` on the trigger | The tooltip adds the id of its description span to the token list and keeps yours. It adds nothing when its text equals the trigger's accessible name. |
