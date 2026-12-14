# CSS classes

The shared class layer styles host and plugin light DOM. Use semantic HTML and keep accessible names, roles, and state on the markup.

Behavior and state belong to an element; a class changes only how a plain element looks. No public class shares a name
with an element.

## Examples

### Status card

```html demo
<article class="mndw-card">
  <header class="mndw-toolbar" aria-label="Device status">
    <h3 class="mndw-type-heading-3">Gateway</h3>
    <span class="mndw-badge mndw-badge--success">Online</span>
  </header>
  <p><span class="mndw-status-dot mndw-status-dot--success" aria-hidden="true"></span> Connected to the network</p>
  <p><span class="mndw-status-dot mndw-status-dot--warning" aria-hidden="true"></span> Update available</p>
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
<div class="mndw-empty" role="status">
  <strong>No connected clients</strong>
  <span>Clients appear here after they join the network.</span>
</div>
<p role="status" aria-busy="true">
  <span class="mndw-spinner" aria-hidden="true"></span>
  Loading client details…
</p>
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

## Reference

- `.mndw-type-heading-1`, `-heading-2`, `-heading-3`, `-body`, `-caption`, `-micro` and `-metric` set one typography role as a `font` shorthand and nothing else. `.mndw-type-mono` and `.mndw-type-numeric` change the family or the figures. Pick the element for the outline, such as `<h3>`, and the class for the look. See [Typography](/ui/typography).
- `.mndw-card` and `.mndw-toolbar` style semantic containers. Add a role and accessible name to a toolbar only when its interaction model needs them.
- `.mndw-alert` supports `--danger`, `--success`, `--warning`, and `--info`; its title and body use `.mndw-alert__title` and `.mndw-alert__body`. Markup owns its role and live-region behavior. For a notice with details and actions and a managed live region, use [`<mndw-status-notice>`](/ui/status-notice).
- `.mndw-badge` and `.mndw-status-dot` support `--danger`, `--success`, `--warning`, and `--info`. Add `aria-hidden="true"` to decorative dots.
- `<mndw-progress>` renders a bar from `value` and `max`, or an indeterminate animated bar without a finite `value`; its `role="progressbar"` and `aria-value*` live on the element. `.mndw-spinner` is decorative and adds no role.
- `.mndw-empty` styles an empty-state container; consumer markup supplies its heading and status semantics.
- `.mndw-link` styles a native `<a>` with readable text color, underline, hover, and `:focus-visible` states; the consumer owns `href` and navigation.
- `.mndw-touch-target` adds an invisible hit area to one existing activation target. The target-size token is zero for fine pointers, so the helper adds no extra area with a mouse. Do not use it for tightly stacked controls.
- `<mndw-field>` groups a label, control, hint, and error through its `label`, `hint`, and `error` properties. It wires `for`, `aria-describedby`, and `aria-invalid`. Use a UI control such as `<mndw-input>`; the field does not paint a native input's border or background.
- `.mndw-simple-table` styles native table markup. `.mndw-simple-table--sticky-head` opts into a sticky header, and native `aria-sort` communicates sort state. For sorting, selection, and virtual rows, use [`<mndw-table>`](/ui/table).
- Native `[hidden]` controls visibility; no state classes are provided.

Host pages import `@mndw/sdk/tokens.css` and `@mndw/ui/styles.css` once.
