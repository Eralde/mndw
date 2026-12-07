# `<mndw-status-notice>`

A notice with a message, optional details, and optional actions, in an info, warning, or error tone. It owns the
presentation and what a screen reader announces. The caller owns the text, every timer, and every request: the element
shows no text of its own, makes no network calls, and has no events.

## Examples

### Tones

```html demo
<mndw-status-notice tone="info">Firmware 5.0.2 is available.</mndw-status-notice>
<mndw-status-notice tone="warning">Showing data from 10:04. The router did not answer.</mndw-status-notice>
<mndw-status-notice tone="error">Could not read the system log.</mndw-status-notice>
```

The error example is an alert, so a screen reader reads it when this page opens. In a plugin, render an `error` notice
when the error happens, not before.

### Details and actions

```html demo
<mndw-status-notice tone="warning">
  Connection lost.
  <span slot="details">Reconnecting in 12 s. The last error was a timeout.</span>
  <mndw-button slot="actions" size="sm" variant="ghost">Reconnect now</mndw-button>
</mndw-status-notice>
```

### Stale data with a caller-owned retry

The page below owns the language, the timestamp, the countdown, and the retry. Retry disables the button and marks it
busy for a moment, then the message changes (a failed attempt keeps the warning, a successful one turns it into an info
notice). The language button swaps the whole catalog, the way a plugin follows the host language. Only the message is
announced; the countdown is not.

<script setup lang="ts">
import {mount} from '../.vitepress/theme/ui-demos/status-notice.js';
</script>

<UiScriptDemo :mount="mount" />

<<< ../.vitepress/theme/ui-demos/status-notice.ts

## Reference

`tone` is `info` (default), `warning`, or `error`. It is an attribute and a property, and it is reflected. An unknown
value is drawn and announced as `info`. The colors are the `.mndw-alert` pairs: `--mndw-info`, `--mndw-warning`, and
`--mndw-danger` (for `error`), each with its `-bg`. All text in the notice takes the tone color.

Slots:

- The default slot is the message. Pass localized text; the element adds none.
- `details` is secondary text on its own row below the message and actions. Localize it yourself, like the message.
- `actions` holds the caller's controls, usually `<mndw-button size="sm">`. The caller sets `disabled`, `aria-busy`, and
  the click handler; the element never does, and it does not stop or re-dispatch events.

`details` and `actions` take no space while their slot is empty. The parts are `notice`, `message`, `actions`, and
`details`.

The `hidden` attribute hides the whole notice (`display: none`), live region included.

### Localized content

The element has no text of its own. Pass strings from your translator, as the CPU temperature widget does:

```vue
<mndw-status-notice tone="warning">
  {{ t('stale.message', {time: lastSuccessTime}) }}
  <mndw-button slot="actions" size="sm" variant="ghost" @click="retry">{{ t('stale.retry') }}</mndw-button>
</mndw-status-notice>
```

`t` comes from `ctx.i18n` (`useTranslator` in Vue, `createTranslator` in Svelte); see
[Plugin translations](/guides/frontend-lifecycle#plugin-translations). The same applies to `details`.

### Announcement

Only the message is a live region: a wrapper around the default slot with `role="status"` (polite) for `info` and
`warning` and `role="alert"` (assertive) for `error`, and `aria-atomic="true"`, so a changed message is read whole,
once. `details` and `actions` are outside it:

- A countdown the caller updates in `details` every second is never announced.
- Actions are not announced and keep their normal place in the tab order; the element sets no `tabindex`, `inert`, or
  `aria-hidden`.

The wrapper is the same node for the life of the element, so changing the message or the tone does not recreate it.
Three limits come from how browsers treat live regions:

- A live region that is inserted already filled is announced for `role="alert"`, but not reliably for `role="status"`.
  To have the first appearance of an `info` or `warning` notice announced, keep the element mounted with an empty
  message and fill the message when there is something to say. The box (padding, border, and background) is drawn only
  while the message has text, so a mounted notice with no message is invisible, and its live region stays in the
  accessibility tree. Whitespace, empty elements, and comments (the anchors a framework leaves for a false `v-if` or
  `@if`) do not count as text. Clear the message again to hide the box (clear `details` and `actions` too; they are not
  boxed without a message). Do not use `hidden` for this: `display: none` removes the region from the accessibility
  tree, so showing it again is an insertion.
- Changing only `tone` is not announced; change the message with it.
- What is read, and when, is up to the screen reader and browser. Check a critical notice with one.

### Layout

The notice wraps by its own width, not the viewport, so it works in a narrow dashboard tile. The message takes the
free width (a basis of `12rem`, and it breaks long words); the actions keep their size and move under the message when
the row is too narrow; `details` is a full-width row. A long `<pre>` or a wide table in `details` needs the caller's
own `overflow: auto`; the element only lets it shrink (`min-width: 0`).

Tokens: `--mndw-info`, `--mndw-warning`, `--mndw-danger` and their `-bg`, `--mndw-border-w`, `--mndw-radius-md`,
`--mndw-space-2`, `--mndw-space-3`, `--mndw-type-body` for the message, and `--mndw-type-caption` for the details.
