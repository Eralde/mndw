# `<mndw-help>`

A small round outlined "?" that shows a short explanation in a tooltip on hover and focus. It is a ghost
[`<mndw-button>`](/ui/button) inside a [`<mndw-tooltip>`](/ui/tooltip), so the focus ring, the touch target, and the
description wiring are the ones those two have. It is not form-associated and fires no events.

## Examples

### Next to a label

The element is a flex box the size of its circle, so it lines up with a label or a field in a flex row with no CSS of
your own.

```html demo
<div style="display: flex; align-items: center; gap: var(--mndw-space-2)">
  <label>Storage type</label>
  <mndw-help
    label="About the storage types"
    text="WebDAV works with Nextcloud and many home servers. S3 works with Backblaze B2 and other Amazon S3 compatible storage."
  ></mndw-help>
</div>
```

### In running text

```html demo
<p>
  The copy is encrypted before it leaves the router
  <mndw-help label="About encryption" text="Only someone with the key can read the copy." placement="right"></mndw-help>
</p>
```

## Reference

Properties, all also attributes:

- `text` is the explanation. It is plain text; with empty `text` there is no tooltip and no description.
- `label` is the button's accessible name: what the help is about, such as "About the storage types". When it is empty
  the name is "Help" in the active UI locale.
- `placement` is `top`, `bottom` (default), `left`, or `right`, as on `<mndw-tooltip>`; the bubble flips when that
  side is clipped.

The tooltip opens after the usual delay on hover and on keyboard focus, and closes on blur, when the pointer leaves, or
immediately on Escape. Focusing the element focuses the button. The element has no slots and no parts; to make a
custom help control, put your own trigger inside a [`<mndw-tooltip>`](/ui/tooltip).

## In frameworks

There is nothing to bind but the two strings, so the element is used the same way everywhere. Pass localized text from
your translator:

```svelte
<mndw-help label={$translator.t('schedule.help-label')} text={$translator.t('schedule.help')}></mndw-help>
```

```vue
<mndw-help :label="t('schedule.help-label')" :text="t('schedule.help')"></mndw-help>
```

```html
<mndw-help [attr.label]="'schedule.help-label' | translate" [attr.text]="'schedule.help' | translate"></mndw-help>
```

Angular needs `CUSTOM_ELEMENTS_SCHEMA` on the component, as for every `<mndw-*>` element; see
[UI components in frameworks](/guides/ui-components).

## ARIA

ARIA lives on the inner button. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label` on the button | Owned: `label`, or "Help" when empty. |
| `aria-describedby` on the button | Owned by the inner tooltip: it points at `text`. |
