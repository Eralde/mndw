# `<mndw-empty-state>`

An empty-content presentation with an optional icon, heading, optional explanation, and action slot. It renders a `div`
and does not create a landmark or live region; use it for stable empty results, not loading or error announcements.

## Examples

### No results and a next step

```html demo
<mndw-empty-state
  icon="layout-dashboard"
  heading="No widgets yet"
  text="Install a widget plugin, then add it to your dashboard."
>
  <mndw-button slot="action" variant="primary">Browse plugins</mndw-button>
</mndw-empty-state>
```

### Compact empty state with a link

```html demo
<mndw-empty-state compact icon="search" heading="No matching packages" heading-level="4">
  <a class="mndw-link" slot="action" href="/packages">Clear filters</a>
</mndw-empty-state>
```

## Reference

`icon` is an optional `MndwIconName`; no icon is rendered unless one is set. The decorative icon has
`aria-hidden="true"`. `heading` is required and rendered as a heading; `heading-level` accepts `2`, `3`, or `4` and
defaults to `2`. `heading-level` reflects its attribute. `text` is optional. Set `compact` to reduce padding and gaps.

Place one or more controls with `slot="action"`. The slot stays hidden while empty. Its children keep their native
activation and focus behavior; use `<mndw-button>` or a named link. The element is not a landmark, status, or alert
region.

Parts are `container`, `title`, `text`, and `actions`. The element inherits the shared typography and color tokens.

## Framework bindings

Use the custom element and its named slot directly:

```svelte
<mndw-empty-state icon="layout-dashboard" heading={emptyTitle} text={emptyText}>
  <mndw-button slot="action">Browse plugins</mndw-button>
</mndw-empty-state>
```

```vue
<mndw-empty-state icon="layout-dashboard" :heading="emptyTitle" :text="emptyText">
  <mndw-button slot="action">Browse plugins</mndw-button>
</mndw-empty-state>
```

```html
<mndw-empty-state icon="layout-dashboard" [heading]="emptyTitle" [text]="emptyText">
  <mndw-button slot="action">Browse plugins</mndw-button>
</mndw-empty-state>
```
