# Reorder a list

`attachReorder(list, options)` from `@mndw/ui` adds pointer drag, keyboard pick-up, move buttons, live
announcements, and focus handling to a list you render. The markup and the order stay yours: the controller proposes
one move in `onMove`, and your code applies it.

## Examples

### A list with a group

Drag a row by its handle, or use the Up and Down buttons. With focus on a handle, press Space or Enter to pick the
row up, use the arrow keys to choose a place, and press Space or Enter again to drop it.

<script setup lang="ts">
import {mount} from '../.vitepress/theme/ui-demos/reorder.js';
</script>

<UiScriptDemo :mount="mount" />

<<< ../.vitepress/theme/ui-demos/reorder.ts

The demo has one group, handles, and the two move buttons. Its source above is the whole example: the page owns the
`rows` model, applies the move in `onMove`, and reads the same data back when it renders the list.

## Reference

### Attach and options

`attachReorder(list, options)` returns a callable attachment: call it or `reorder.detach()` to detach. Calling
`attachReorder` again on the same list replaces the options and returns the same attachment without interrupting an
active move (unless the new options have `disabled: true`).

| Member | Behavior |
| --- | --- |
| `reorder()` or `reorder.detach()` | Ends an active move, removes listeners, the live region, the `data-mndw-reorder-root` attribute, and the drag layer. A stale detach from an earlier attachment does nothing. |
| `reorder.update(options)` | Replaces the options object without re-attaching. An active move continues unless `options.disabled` is `true`, which cancels it. Creates or removes the live region when `announce` is added or removed. |
| `reorder.cancel()` | Ends a pointer drag or a keyboard move with nothing changed. A keyboard move announces its canceled text. |

The controller keeps the options object you pass and reads its properties when it needs them, so getters work.
`update(options)` replaces that object. A move that starts and finishes without an `update` sees the current getter
values. The controller emits no custom DOM events; moves arrive in `onMove`, announcements in the live region or
`announce`, and move-button clicks are ordinary button clicks.

| Option | Type and default | Behavior |
| --- | --- | --- |
| `onMove` | `(move: ReorderMove) => boolean \| void \| Promise<boolean \| void>`, required | Called once per completed move. Return `false` to refuse it or a promise if the list is drawn later. The controller waits for the promise and one animation frame, then reads the row's real place from the DOM for focus, the announcement, and where the copy lands. It never changes the list itself. |
| `labels` | `Partial<ReorderLabels>`, default catalog texts | Replaces any of the announcement texts. See [Announcements, texts, and labels](#announcements-texts-and-labels). |
| `announce` | `(text: string, kind: ReorderAnnouncementKind) => void`, default built-in live region | Sends announcements to your own live region instead. The controller creates no live region while this is set. Kinds are `picked-up`, `position`, `moved`, and `canceled`. |
| `scroller` | `() => HTMLElement \| undefined`, default nearest scrolling ancestor | The element edge auto-scroll moves and the default box for the drop line. The default walks ancestors through shadow roots and takes the nearest one with `overflow-y` of `auto`, `scroll`, or `overlay` and `scrollHeight > clientHeight`. Return `undefined` (or a page root such as `document.body`) to use the page scroller. |
| `preview` | `(row: HTMLElement) => HTMLElement \| {element: HTMLElement; remove?: () => void}`, default clone | Builds the floating copy for a pointer drag. It receives the dragged row element (not the group header). Returning `{element, remove}` lets you clean up extra nodes when the copy goes away. Keyboard moves never create a copy. |
| `previewContainer` | `() => Element \| undefined`, default the list's shadow root when it is in one, otherwise `document.body` | Where the drag layer (floating copy and drop line) is appended. Returning `undefined` uses the default. |
| `lineBounds` | `() => {top: number; bottom: number; left: number; right: number} \| undefined`, default scroller rect or viewport | The box the drop line is clipped to. The line is hidden when its `top` is outside `top`–`bottom`; its ends are cut at `left` and `right`. |
| `reducedMotion` | `() => boolean`, default `prefers-reduced-motion: reduce` | When true, the copy is removed at once instead of landing with a transform transition. Edge scrolling and following the pointer still work. |
| `disabled` | `boolean`, default `false` | Blocks a new pointer drag, keyboard pick-up, or move button. A move is also canceled when `disabled` reads `true` during it: a pointer drag at its next move or release, a keyboard move at its next key press or click, or immediately on `update` with `disabled: true`. |

```ts
import {type ReorderMove, type ReorderOptions, attachReorder} from '@mndw/ui';

let readonly = false;
const list = document.createElement('ul');
const options: ReorderOptions = {
  onMove: (move: ReorderMove) => {
    console.log(move.id, move.to.parentId, move.to.index);
  },
  get disabled() {
    return readonly;
  },
  labels: {
    moved: ({label, pos, total}) => `${label} moved to ${pos} of ${total}`,
  },
};
const reorder = attachReorder(list, options);

readonly = true;
reorder.update(options);
reorder.detach();
```

### ReorderMove

Every completed move calls `onMove` with one `ReorderMove`.

| Field | Meaning |
| --- | --- |
| `id` | `data-mndw-reorder-id` of the moved row. |
| `from` | `{parentId, index}` of the row where it was: `parentId` is `null` at top level or the group row's id; `index` is its zero-based position. |
| `to` | `{parentId, index}` of the target. `index` counts the rows in the target container without the moved row. |
| `beforeId` | The row it lands before in the target container, or `null` for the end. |
| `via` | `'pointer'`, `'keyboard'`, or `'button'`. |

`onMove` returning `false` or leaving the row in its old place is treated as unchanged: the controller still restores
focus, but does not announce a move. A keyboard or button move announces the canceled text instead. If `onMove`
throws or rejects, the controller restores focus and rethrows the error in a microtask after cleanup.

### Markup attributes

Table, list, or `div` markup can hold the rows; the controller only reads these attributes.

| Attribute | On | Meaning |
| --- | --- | --- |
| `data-mndw-reorder-id="<id>"` | A row | A row that can be moved. Ids must be unique in the attached list. A row without a handle cannot be moved but still counts as a place. |
| `data-mndw-reorder-handle` | A real `<button>` or `<mndw-button>` inside the row | The drag and keyboard handle. Give it its own accessible name. The nearest attached list above the handle owns it, so a reorder list inside a row of another list works. |
| `data-mndw-reorder-label="<name>"` | A row | The name used in announcements, such as "Backup". Without it the controller uses `itemFallback` ("Item 3"). |
| `data-mndw-reorder-container` | An element inside a group row | Makes the row a group. Direct child rows with `data-mndw-reorder-id` are the group's rows. It must exist for an empty group too: it is the box to drop into. A container with no client rectangle (for example a collapsed or `display: none` group) is not a drop target, and the row behaves as a plain row. |
| `data-mndw-reorder-header` | An element inside a group row | The group's own row. A group needs both `data-mndw-reorder-header` and `data-mndw-reorder-container`. The header is what the floating copy is made from and what the first place in the group is measured from. |
| `data-mndw-reorder-move="up"` or `"down"` | A button inside a row (optional) | A click moves the row to the previous or next place, with the same places, announcement, and focus as the keyboard. A disabled button (`disabled`, `aria-disabled="true"`, or `:disabled`) is ignored. |
| `data-mndw-reorder-skip` | Anything inside a row (optional) | Left out of the default floating copy; mark controls that should not appear in the copy. |
| `data-mndw-reorder-with="<id>"` | An element next to a row in the same container (optional) | Belongs to that row's block: its rectangle joins the row for drop places and lines, no line is drawn between them, and it is dimmed with the row. It is not copied. Used for a table's detail row under an expanded row. |

Give the list itself `tabindex="-1"` and an accessible name (for example `aria-label`): focus goes there when the
moved row is gone. The handle must be a real button for keyboard pick-up, because pick-up and drop are delivered as a
`click` with `detail === 0` on the handle (what Space and Enter on a button produce).

### State attributes and styling hooks

The controller writes four attributes you may style. Their default look comes from a small `<style>` element
inserted into the document (and into the list's shadow root when it has one) at attach; its rules on your elements
use `:where()`, so they have no specificity and any rule of yours wins.

| Attribute | Written on | Meaning |
| --- | --- | --- |
| `data-mndw-reorder-root` | The attached list | Present while attached; removed on detach. |
| `data-mndw-reorder-active` | The list | Present during a pointer drag or keyboard move. |
| `data-mndw-reorder-dragging` | The moved row, and any `data-mndw-reorder-with` rows | Present during the move. |
| `data-mndw-reorder-target` | The group row a drop would go into | Present while a drop would go into this group. |

The drag layer and announcement use these class names, also documented hooks:
`.mndw-reorder-layer` (the fixed drag layer, with `aria-hidden` and `inert`, shown in the top layer with the Popover
API where available), `.mndw-reorder-line` (the drop line), `.mndw-reorder-preview` (the floating copy), and
`.mndw-reorder-live-region` (the visually hidden live region).

| Hook | Default look and tokens |
| --- | --- |
| Handle | `touch-action: none`, `cursor: grab`, no text selection. |
| List while active | `cursor: grabbing`, no text selection; the active dragging handle uses `cursor: grabbing`. |
| `data-mndw-reorder-dragging` | `opacity: 0.4`. |
| `data-mndw-reorder-target` | Dashed outline with `--mndw-border-w`, `--mndw-accent`, `--mndw-space-1`, and `--mndw-radius-md`. |
| `.mndw-reorder-line` | Two border widths high, centered on the place, rounded with `--mndw-radius-sm`, colored with `--mndw-accent` and `--mndw-border-w`. Uses `Highlight` in forced-colors mode. |
| `.mndw-reorder-preview` | Raised surface: `--mndw-accent` outline, `--mndw-shadow-2`, `--mndw-surface-raised`, `--mndw-radius-md`; a copied `<li>` is wrapped in a `<ul>` with its list style removed. |
| `.mndw-reorder-layer` | Fixed, maximum `z-index`, transparent, `pointer-events: none`; uses `popover="manual"` and `showPopover()` when available. |

### Keyboard

On a focused handle:

| Key | Not picked up | Picked up |
| --- | --- | --- |
| Space or Enter | Picks the row up | Drops it at the place shown by the line |
| Arrow Down / Arrow Up | Does nothing | Moves to the next / previous place |
| Home / End | Does nothing | Moves to the first / last place |
| Escape | Does nothing; the key reaches the page | Cancels the move; the key is eaten |
| Tab or focus moving anywhere else | Works normally | Cancels the move |

Pick-up and drop arrive as a `click` with `detail === 0` on the handle, so a real `<button>` is required. A mouse click
or tap has `detail >= 1` and does nothing when it does not move the row. Keys with Ctrl, Alt, or Meta are left alone,
so shortcuts such as Ctrl+Z reach the page.

The places are every slot the pointer could drop into, top to bottom: before each top-level row, every place inside
each group (an empty group has one), after each group, and the end. The row's own place is skipped when stepping, so a
row inside a group can leave it and the keyboard can reach an empty group. Pick-up shows the line at the current
place without a floating copy; each arrow step scrolls the scroller just enough to keep the line in view. The data
does not change until the drop: one drop is one `onMove`.

While a row is picked up, the controller listens for focus leaving the handle, a press on a handle, the window
losing focus, the page becoming hidden, the list or dragged row disappearing, or the row structure changing. All of
these cancel the move with nothing changed. A keyboard cancel announces the canceled text; Escape always puts focus
back on the handle (or on the list if the row is gone), a structure-change cancel restores focus when focus was lost,
and Tab or a click elsewhere leaves focus where the user moved it. A mutation that only re-creates rows with the
same ids and nesting does not cancel a keyboard move: the new handle receives focus and the move continues. Changing
the ids or nesting (for example after an external undo) does cancel it.

### Move buttons and screen readers

Give each row Move up and Move down buttons with `data-mndw-reorder-move="up"` and `"down"`, as the demo does. They
move the row to the previous or next place of the same list the arrow keys use, call `onMove`, announce the result,
and return focus: the same direction button on the row in its new place when it is still enabled, otherwise the other
direction button, otherwise the handle, otherwise the list. Clicking a move button while a keyboard move is active
cancels the keyboard move first (announcing canceled) and then performs the button move. Set `disabled` from your
data: only the very first top-level row has no place above it and only the very last top-level row has no place
below it; a row inside a group always has a place on both sides (it can leave the group), so leave its buttons
enabled.

The buttons are the dependable path for screen readers and synthetic clicks. Pick-up from a handle requires
`click.detail === 0`; some screen reader activations (for example Firefox browse-mode activate, iOS VoiceOver
double-tap, or Switch Control) may send a different mouse activation, and TalkBack or Android Switch Access may pick
up a row without delivering arrow keys. A click on a move button works regardless of `detail` and needs no arrow
keys. It also gives keyboard and assistive-technology users the drag-free alternative required by WCAG 2.5.7.

### Groups and empty groups

One level of groups is supported:

- A group row is a top-level row with both `data-mndw-reorder-header` and `data-mndw-reorder-container`. A group row
  moves only at top level; it never drops into another group.
- Over a group, from the lower half of its header to the bottom of its block, a row from outside goes into the group
  at the place under the pointer (at any x). A row that is already in that group goes into it too, unless the pointer
  is below the header on the group's start side: then it leaves the group and lands right after it. The start side is
  the left edge in a left-to-right list and the right edge in a right-to-left list.
- An empty group is a visible container with no row children. It has one destination, at index 0, and takes a drop
  from the lower half of its header down through its block. The author draws the box; it can be zero height as long
  as it has a client rectangle.
- The first place of a group is drawn in the gap under its header; a line after the last row is drawn half a gap
  below it.
- A container whose element is not drawn (no client rectangle) is not a place to drop into.

Containers inside a group's rows are ignored; deeper nesting is not supported.

### Pointer behavior, copy, and cancel cases

Pointer drag starts on the primary pointer's main button on a handle that is not disabled. The handle captures the
pointer; move, release, and cancel are still heard on the document in the capture phase, so re-rendering other rows
does not lose the gesture; replacing the dragged row or its handle ends the drag (below). A press becomes a drag
after 4 px; a tap or release before that does nothing. A second finger is ignored. Text selection and the context
menu are prevented during the gesture. The handle has `touch-action: none`, so a finger on the handle drags the row
while a finger elsewhere on the row scrolls the page; a whole-row drag without a handle is not offered. The drop
uses the pointer position where it was released, not its last move. A pointer drag says nothing until the drop.

Nothing in your data or DOM order changes while the pointer moves: the row stays in place, dimmed, with
`data-mndw-reorder-dragging`. Both the line and the copy live in one layer appended to `previewContainer()` and shown
in the top layer when the Popover API exists (otherwise fixed with the highest `z-index`), so they sit above host
overlays. `lineBounds` clips the line vertically and horizontally; an external scroll (a wheel during the drag, on
the document or window) looks for the drop place again.

Edge auto-scroll starts within 56 px of the top or bottom edge of the scroller (the viewport when the page scrolls),
from 45 to 840 px/s, faster nearer the edge, and stops at the end of the scroll range. The scroller is looked up
again at each step, so a shadow root or a non-scrolling ancestor is handled.

The default floating copy is made from the dragged row, or from the group's header for a group row. It clones the
source, removes `[data-mndw-reorder-skip]` elements from the clone, and strips `id`, `tabindex`, `name`, `for`, and
every `data-mndw-reorder-*` attribute from the clone and its descendants. A copied `<li>` is wrapped in a `<ul>`. The
copy is marked `aria-hidden` and `inert`, starts at the pointer's offset inside the source, appears with the first
move past the 4 px threshold (not with the press), and follows the pointer. If the copy is shorter than the pointer's
vertical offset, the pointer is kept at half the copy's height instead of near its bottom edge. A custom `preview`
result gets the same class, `aria-hidden`, `inert`, and width from the source if it has no inline width; its
`remove` callback runs when the layer is removed. After a drop or Escape, the copy moves onto the row's real place
with a transform transition (using `--mndw-duration-base` and `--mndw-easing`) and is removed after the transition
timeout; with reduced motion it is removed at once. Other cancels remove the copy at once. Starting another drag or
detaching removes a settling copy too.

Cancel cases:

| Case | Pointer drag | Keyboard move |
| --- | --- | --- |
| Escape | Cancels once the drag has begun and eats the key; before the 4 px threshold the key reaches the page | Cancels and eats the key; announces canceled |
| `pointercancel`, `lostpointercapture` | Cancels without a move | — |
| Mouse button found released on a move | Cancels without a move | — |
| Window loses focus or page becomes hidden | Cancels without a move | Cancels and announces canceled |
| Focus leaves the handle (Tab, click elsewhere) | — | Cancels and announces canceled; Tab is not prevented |
| A pointer press on a handle | — | Cancels the keyboard move and announces canceled, then the press starts |
| Dragged row or list gone, row structure changed | Cancels without a move | Cancels and announces canceled; restores focus if focus was lost |
| `cancel()`, `detach()`, or `update` with `disabled: true` | Cancels and removes the copy at once | Cancels and announces canceled |
| `disabled` reads `true` during the move (getter) | Cancels at the next pointer move or release; the copy returns to the row, line hidden, nothing dropped | Cancels at the next keydown or click; announces canceled, returns focus to the handle, nothing dropped |

A framework that re-creates rows can end a pointer drag: pointer capture is on the handle, so when the dragged row or
its handle is replaced during the drag, the browser releases capture and the drag ends with nothing changed.
Re-rendering other rows with the same ids and nesting is fine. Key rows by a stable id (not by fresh object identity
on every render) so the dragged row and its handle stay the same nodes.

### Announcements, texts, and labels

Unless `announce` is supplied, the controller keeps one polite live region per attached list, created at attach: a
visually hidden `.mndw-reorder-live-region` with `role="status"`, `aria-live="polite"`, and `aria-atomic="true"`.
It is put in the nearest `dialog` or `[role="dialog"]` above the list (walking through shadow hosts), otherwise in
the list's shadow root, otherwise in `document.body`. A repeated sentence is made audible with an alternating
invisible zero-width space. When `announce` is supplied, no region is created and the callback receives the same
text and kind. Detach removes the region; `update` creates or removes it when `announce` is added or removed.

Default English texts live in the `@mndw/ui` catalog under `reorder` and follow the host language through
`setMndwUiLocale`, like the rest of the package.

| Label | Receives | Default English text |
| --- | --- | --- |
| `pickedUp` | `{label, pos, total, group}` | `{label} picked up.` |
| `help` | no arguments | `Arrow keys move it, Space drops it, Escape cancels.` |
| `position` | `{label, pos, total, group}` | `Position {pos} of {total}` |
| `positionInGroup` | `{label, pos, total, group}` | `Position {pos} of {total} in group {group}` |
| `moved` | `{label, pos, total, group}` | `{label} moved to position {pos} of {total}` |
| `movedInGroup` | `{label, pos, total, group}` | `{label} moved to position {pos} of {total} in group {group}` |
| `canceled` | `{label, pos, total, group}` | `{label} not moved` |
| `itemFallback` | `index: number` | `Item {index}` |

`labels` replaces any of these with `(values) => string` (or `() => string` for `help`, `(index) => string` for
`itemFallback`). `{label}` is the row's `data-mndw-reorder-label`, or `itemFallback` for the announced position;
`{group}` is the group row's label; `{pos}` is one-based; `{total}` always counts the moved row in the target
container (for a keyboard position, as if it were already there). On pick-up the controller says the picked-up text,
then the position (or position-in-group) with a period, then the help text. For example: "Connected clients picked
up. Position 1 of 3 in group Home network. Arrow keys move it, Space drops it, Escape cancels."

The kinds passed to `announce(text, kind)` are:

| Kind | When |
| --- | --- |
| `picked-up` | A row is picked up with the keyboard. |
| `position` | The keyboard place changes (arrow, Home, or End). |
| `moved` | A move was applied and the DOM position changed, after `onMove` and one animation frame. It names the real position the controller read from the DOM. |
| `canceled` | A keyboard move was canceled or dropped where it was, or a keyboard or button move was refused or unchanged. Pointer cancellations and unchanged pointer drops are silent. |

### Framework wrappers

`@mndw/ui` exports the controller; each framework package wraps it the same way as the scrollbar attachment:

| Package | Use |
| --- | --- |
| `@mndw/ui-svelte` | `<ul {@attach reorder(options)}>`, with `reorder` |
| `@mndw/ui-vue` | `<ul v-mndw-reorder="options">`, with `vMndwReorder` |
| `@mndw/ui-angular` | `<ul [mndwReorder]="options">`, with `MndwReorderDirective` |

#### Svelte

`@mndw/ui-svelte` exports `reorder(options)`, a Svelte attachment for `<ul {@attach reorder(options)}>`. Keep one
stable options object for the list's life and use getters for reactive state:

```ts
import type {ReorderOptions} from '@mndw/ui';

let readonly = false;
const options: ReorderOptions = {
  onMove: () => undefined,
  get disabled() {
    return readonly;
  },
};
```

The attachment calls `attachReorder` once and detaches on teardown; it does not call `update`. The controller reads
the options object's getters live, so a state change read only inside a getter does not re-run the attachment and
does not end a drag. An object literal that reads reactive state while it is made (`{@attach reorder({onMove, disabled:
readonly})}`) creates a new attachment when that state changes, which detaches and re-attaches and ends a move in
progress. Because Svelte does not call `update`, a `disabled` getter that turns `true` does not cancel at once: a
pointer drag is canceled at its next move or release (its copy returns to the row and the line hides), and a
keyboard move at its next key press or click (it announces canceled and returns focus to the handle); nothing is
dropped. Vue and Angular call `update` when their binding changes, so `disabled: true` there cancels the move
immediately.

Key rows by a stable id, for example `{#each rows as row (row.id)}`. A pointer drag holds pointer capture on the
dragged row's handle; if the row or handle is re-created during the drag (for example by keying on fresh objects),
the drag ends with nothing changed. A keyboard move survives a re-created handle when the row ids and nesting stay
the same: the new handle gets focus.

#### Vue

`@mndw/ui-vue` exports the `v-mndw-reorder` directive (`vMndwReorder`) for `<ul v-mndw-reorder="options">`. In
`<script setup>` the imported `vMndwReorder` name registers the `v-mndw-reorder` directive automatically; outside
`<script setup>` register it with `app.directive('mndw-reorder', vMndwReorder)`. It attaches on `mounted`, calls
`update(binding.value)` on `updated` without re-attaching, and detaches on `unmounted`. It calls `update` on every
re-render hook, so any re-render while the bound options read `disabled: true` cancels an active move, not only a new
binding value.

Key rows by a stable id with `v-for` and `:key="row.id"`. If the dragged row or its handle is re-created during a
pointer drag, the drag ends with nothing changed; a keyboard move survives a re-created handle with the same row id
and nesting.

#### Angular

`@mndw/ui-angular` exports standalone `MndwReorderDirective` (`[mndwReorder]`). Bind a required `ReorderOptions`
input with `<ul [mndwReorder]="options">`. The directive attaches after the view is ready outside Angular's zone,
updates its options on input changes without re-attaching, and detaches on destroy. `onMove` and `announce` run
inside Angular's zone; the controller's listeners run outside it. An input change with `disabled: true` cancels an
active move.

Track rows by a stable id, for example with `@for` and `track row.id` or a `trackBy` function. A pointer drag whose
dragged row or handle is re-created ends with nothing changed; a keyboard move survives a re-created handle with the
same row id and nesting.

### Testing

`@mndw/ui/testing` exports three helpers for lists:

- `moveReorderRow(list, id, {parentId, index})` runs the controller's own drop path (it calls `onMove`, announces,
  and focuses) without geometry. It returns a promise; the list must be attached already. A missing row or the same
  place does nothing, and `index` is clamped to the target container. It sends `via: 'pointer'`, so a refused or
  unchanged move announces nothing; use the keyboard or button path in a test that checks that announcement.
- `layoutReorderList(list, options?)` gives rows mock rectangles for tests in happy-dom (which has no layout). Options
  are `rowHeight` (default 20), `gap` (default 4), `indent` (default 24), `width` (default 300), and `top` (default
  0); it sets `row-gap` on the list and containers and returns a `Map` from row id to `DOMRect`. It handles groups,
  empty groups, and `data-mndw-reorder-with` rows.
- `reorderPointerEvent(type, init?)` makes a bubbling, cancelable primary mouse `PointerEvent` with `pointerId: 1`,
  `button: 0`, and `buttons` set for `pointerdown`/`pointermove`; pass `init` to override fields.

```ts
import {type ReorderMove, attachReorder} from '@mndw/ui';
import {layoutReorderList, moveReorderRow} from '@mndw/ui/testing';
import {expect} from 'vitest';

async function testReorder(): Promise<void> {
  const list = document.createElement('ul');

  list.innerHTML = '<li data-mndw-reorder-id="a"><button data-mndw-reorder-handle>A</button></li>'
    + '<li data-mndw-reorder-id="b"><button data-mndw-reorder-handle>B</button></li>';
  document.body.append(list);
  layoutReorderList(list);

  const controller = attachReorder(list, {
    onMove: (move: ReorderMove) => {
      const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
      const before = move.beforeId === null ? null : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

      if (row !== null) {
        list.insertBefore(row, before);
        layoutReorderList(list);
      }
    },
  });

  await moveReorderRow(list, 'b', {parentId: null, index: 0});

  const order = [...list.querySelectorAll('[data-mndw-reorder-id]')]
    .map((row) => row.getAttribute('data-mndw-reorder-id'));

  expect(order).toEqual(['b', 'a']);
  controller.detach();
}
```

The keyboard path needs no helper: `handle.click()` picks up and drops, and `press()` from `@mndw/ui/testing`
dispatches a bubbling `keydown` for the arrow, Home, End, Escape, and Tab keys. `press()` takes an element with
`updateComplete` first (for example the demo's `<mndw-button>` handle) and accepts the event target as `from`; for a
plain `<button>` handle, dispatch a bubbling cancelable `KeyboardEvent('keydown', {key, bubbles: true})` on the
handle instead.

### Not supported

Deeper nesting than one group level, moving rows between two separate attached lists, horizontal lists, grids, and
vertical writing modes are not supported. The geometry is vertical only; right-to-left lists are supported for the
group start-side rule and the first-place line.
