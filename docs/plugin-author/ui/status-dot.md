# `<mndw-status-dot>`

A compact status marker with a text label. Color reinforces the state; the label is visible and is also the accessible
name.

## Examples

### States

```html demo
<mndw-status-dot state="success" label="Connected"></mndw-status-dot>
<mndw-status-dot state="warning" label="Waiting for approval"></mndw-status-dot>
<mndw-status-dot state="danger" label="Backend failed"></mndw-status-dot>
<mndw-status-dot state="info" label="Starting"></mndw-status-dot>
<mndw-status-dot state="neutral" label="Stopped"></mndw-status-dot>
```

## Reference

`state` accepts `neutral`, `success`, `warning`, `danger`, or `info`; it defaults to `neutral`. `label` is optional and
provides visible text plus the host's accessible name. If omitted or blank, the element shows a localized state name:
Inactive, OK, Warning, Error, or Info. The dot itself is decorative and hidden from assistive technology. The element
uses `role="img"`, so an adjacent copy of the label is unnecessary.

ARIA is supplied through `ElementInternals`, so an authored `aria-label` takes precedence.

The `dot` and `label` parts are available for styling. The neutral state uses a gray dot, `--mndw-text-subtle` mixed 60 %
toward `--mndw-bg`, which is paler than the text in the light theme and darker than it in the dark one. The other states
use `--mndw-success`, `--mndw-warning`, `--mndw-danger`, and `--mndw-info`. The dot keeps a visible outline in
forced-colors mode.

## ARIA

| Element | Role | Accessible name | Notes |
| --- | --- | --- | --- |
| `<mndw-status-dot>` | `img` | `label`, or localized state name | The dot is decorative. Author `aria-label` takes precedence. |

## Framework bindings

Use the custom element directly. Keep `state` and `label` in the same reactive binding so the visual state and text
stay together:

```svelte
<mndw-status-dot state={connectionState} label={connectionLabel}></mndw-status-dot>
```

```vue
<mndw-status-dot :state="connectionState" :label="connectionLabel"></mndw-status-dot>
```

```html
<mndw-status-dot [state]="connectionState" [label]="connectionLabel"></mndw-status-dot>
```
