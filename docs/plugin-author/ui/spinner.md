# `<mndw-spinner>`

A busy indicator that renders a visible label and announces it through a polite `role="status"` region. The label is
`Loading…` by default and follows the UI locale; set `label` for a specific operation.

## Examples

### Default and custom labels

```html demo
<mndw-spinner></mndw-spinner>
<mndw-spinner label="Reading packages"></mndw-spinner>
```

### Mark a busy region

```html demo
<section aria-busy="true" aria-label="Package list">Package list is updating.</section>
<mndw-spinner label="Loading packages"></mndw-spinner>
```

Keep the spinner outside the busy region because assistive technology may defer announcements from busy content.

## Reference

`label` is a string property and attribute. It defaults to the localized `Loading…` text and is both visible and the
status region's accessible name. The rotating ring is decorative and hidden from assistive technology. The element
does not set `aria-busy` on a parent; mark a region busy when its contents are still loading.

The host element has `role="status"` and an `aria-label` derived from `label`, through `ElementInternals`; an authored
`aria-label` takes precedence. Its `spinner` and `label` parts are available for styling. `prefers-reduced-motion`
slows the rotation.

## ARIA

| Element | Role | Accessible name | Notes |
| --- | --- | --- | --- |
| `<mndw-spinner>` | `status` | `label`, or localized `Loading…` | The ring is decorative. Author `aria-label` takes precedence. |

## Framework bindings

Use the custom element directly in each framework template; its string property is an ordinary attribute:

```svelte
<mndw-spinner label={loadingLabel}></mndw-spinner>
```

```vue
<mndw-spinner :label="loadingLabel"></mndw-spinner>
```

```html
<mndw-spinner [label]="loadingLabel"></mndw-spinner>
```
