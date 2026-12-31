# CSS classes

The shared class layer styles host and plugin light DOM. Use semantic HTML and keep accessible names, roles, and state on the markup.

Behavior and state belong to an element; a class changes only how a plain element looks. No public class shares a name
with an element.

## Examples

### Status card

```html demo
<article style="display:grid;gap:var(--mndw-space-3);padding:var(--mndw-space-4);border:var(--mndw-border-w) solid var(--mndw-border);border-radius:var(--mndw-radius-md)">
  <header style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
    <h3 class="mndw-type-heading-3">Gateway</h3>
    <span class="mndw-badge mndw-badge--success">Online</span>
    <span class="mndw-badge mndw-badge--plain">Controller</span>
  </header>
  <mndw-status-dot state="success" label="Connected to the network"></mndw-status-dot>
  <mndw-status-dot state="warning" label="Update available"></mndw-status-dot>
  <mndw-progress label="Applying update"></mndw-progress>
</article>
```

### Alerts

```html demo
<div class="mndw-alert mndw-alert--danger" role="alert">
  <div class="mndw-alert__title">Connection failed</div>
  <div class="mndw-alert__body">Check the network connection and retry.</div>
</div>
<div class="mndw-alert mndw-alert--success" role="status">
  <div class="mndw-alert__title">Settings saved</div>
  <div class="mndw-alert__body">Changes are active.</div>
</div>
<div class="mndw-alert mndw-alert--warning" role="status">
  <div class="mndw-alert__title">Low storage</div>
  <div class="mndw-alert__body">Some history may be removed.</div>
</div>
<div class="mndw-alert mndw-alert--info" role="status">
  <div class="mndw-alert__title">Scheduled maintenance</div>
  <div class="mndw-alert__body">The service will restart tonight.</div>
</div>
```

### Empty and busy states

```html demo
<mndw-empty-state icon="activity" heading="No connected clients" text="Clients appear here after they join the network.">
  <mndw-button slot="action" variant="secondary">Refresh</mndw-button>
</mndw-empty-state>
<mndw-spinner label="Loading client details"></mndw-spinner>
```

### Text links

```html demo
<a class="mndw-link" href="/settings/general">Open settings</a>
```

### Touch target

Add `.mndw-touch-target` to one element that already handles activation:

```html demo
<button class="mndw-touch-target" type="button" aria-label="Refresh">
  <mndw-icon name="refresh"></mndw-icon>
</button>
```

On coarse pointers, the class adds a centered, invisible 44 px hit area with a pseudo-element. It does not change the
element's layout size. The pseudo-element can overlap neighboring controls, so use the class only where that extra
area is clear; give stacked controls real row height instead. The helper does not set `touch-action: manipulation`:
the host uses a responsive viewport, so there is no legacy tap delay to remove and double-tap zoom stays available.

### Field and table

```html demo
<mndw-field label="Network name" hint="Shown to nearby devices." error="Choose a different name.">
  <mndw-input id="network-name" value="Home"></mndw-input>
</mndw-field>

<table class="mndw-simple-table mndw-simple-table--sticky-head">
  <caption>Recent connections</caption>
  <thead>
    <tr><th scope="col" aria-sort="descending">Device</th><th scope="col">Status</th></tr>
  </thead>
  <tbody>
    <tr><td>Office laptop</td><td>Connected</td></tr>
    <tr><td>Living room display</td><td>Idle</td></tr>
  </tbody>
</table>
```

### Fields under a control

Some fields make sense only while a switch, checkbox or radio above them is on. mndw puts them in a `<fieldset>` with
`.mndw-subfields` right after that control: a line at the start edge and a step in. The fieldset gets the control's
label as its `aria-label`, so a screen reader names the group.

```html demo
<mndw-switch checked>Messages from plugins</mndw-switch>
<fieldset class="mndw-subfields" aria-label="Messages from plugins">
  <mndw-field label="Which messages">
    <mndw-select value="warning">
      <mndw-option value="all">All</mndw-option>
      <mndw-option value="warning">Warnings and errors</mndw-option>
      <mndw-option value="error">Only errors</mndw-option>
    </mndw-select>
  </mndw-field>
</fieldset>
```

This is how mndw itself does it, not a rule for plugins. The class sets no state: each field keeps its own `disabled`.
Which fields are shown depends on how many there are:

- One or two fields, sometimes three: always shown, each `disabled` while the control is off, with no error under a
  disabled field. The person sees what the control governs, and the page does not move.
- A middle-sized group, about three to six fields: may appear only while the control is on, when turning it on changes
  nothing on the device yet, as in a form with a Save button or in a setting of the page's own look.
- A long group: folded into a row of `<mndw-accordion>` with the switch in its `actions`. The row opens without turning
  the switch on.
- A choice of one out of several, such as a select or radio group: only the fields of the chosen value.
- No line when the whole card belongs to the control: the card is the group already.

A switch acts at once, also in a list or a filter; a checkbox waits for a Save or confirm button. Use one level only: no
group inside a group.

## Reference

- `.mndw-type-heading-1`, `-heading-2`, `-heading-3`, `-body`, `-caption`, `-micro` and `-metric` set one typography role as a `font` shorthand and nothing else. `.mndw-type-mono` and `.mndw-type-numeric` change the family or the figures. Pick the element for the outline, such as `<h3>`, and the class for the look. See [Typography](/ui/typography).
- `.mndw-alert` supports `--danger`, `--success`, `--warning`, and `--info`; its title and body use `.mndw-alert__title` and `.mndw-alert__body`. Markup owns its role and live-region behavior. For a notice with details and actions and a managed live region, use [`<mndw-status-notice>`](/ui/status-notice).
- `.mndw-badge` marks a state with a small dot and normal caption text; its dot is gray without a tone and uses
  `--danger`, `--success`, `--warning`, or `--info` when set. Use `.mndw-badge mndw-badge--plain` for muted caption text that
  describes information, such as a kind or source, without a dot. Neither style draws a box. A title or tooltip keeps
  its dotted underline. Use [`<mndw-status-dot>`](/ui/status-dot) when you want a named state component; use
  `.mndw-badge` to style existing markup.
- `<mndw-progress>` renders a bar from `value` and `max`, or an indeterminate animated bar without a finite `value`; its `role="progressbar"` and `aria-value*` live on the element. For an operation announced as loading, use [`<mndw-spinner>`](/ui/spinner).
- [`<mndw-empty-state>`](/ui/empty-state) owns its icon, heading, optional text, and action slot. It does not create a live region.
- No shared card or toolbar utility classes are provided; use semantic HTML and your own layout CSS.
- `.mndw-link` styles a native `<a>` with readable text color, underline, hover, and `:focus-visible` states; the consumer owns `href` and navigation.
- `.mndw-touch-target` adds an invisible hit area to one existing activation target. The target-size token is zero for fine pointers, so the helper adds no extra area with a mouse. Do not use it for tightly stacked controls.
- `<mndw-field>` groups a label, control, hint, and error through its `label`, `hint`, and `error` properties. It wires `for`, `aria-describedby`, and `aria-invalid`. Use a UI control such as `<mndw-input>`; the field does not paint a native input's border or background.
- `.mndw-simple-table` styles native table markup. `.mndw-simple-table--sticky-head` opts into a sticky header, and native `aria-sort` communicates sort state. For sorting, selection, and virtual rows, use [`<mndw-table>`](/ui/table).
- `.mndw-subfields` marks the fields that belong to the control right above them: a line at the start edge and a step in. mndw puts it on a `<fieldset>` (or an element with `role="group"`) and names it with the control's label through `aria-label`. The class sets no state: `disabled` stays on each field. Use one level only.
- `.mndw-switch-note` marks the text a page puts right after a `<mndw-switch layout="responsive">`. On a narrow screen it ends before the switch's track; on a wide screen it does nothing. See [Responsive rows](/ui/switch#responsive-rows).
- Native `[hidden]` controls visibility; no state classes are provided.

Host pages import `@mndw/sdk/tokens.css` and `@mndw/ui/styles.css` once.
