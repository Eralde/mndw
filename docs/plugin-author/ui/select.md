# `<mndw-select>`

Uses slotted `<mndw-option>` children. A user selection fires native `input` and `change` events; read the current
string from `.value`.

## Examples

### Options

```html demo
<mndw-select label="Network" name="network">
  <mndw-option value="lan">LAN</mndw-option>
  <mndw-option value="guest">Guest</mndw-option>
  <mndw-option value="iot">IoT</mndw-option>
</mndw-select>
```

### Preselected value

```html demo
<mndw-select label="Address family" value="ipv4">
  <mndw-option value="ipv4">IPv4</mndw-option>
  <mndw-option value="ipv6">IPv6</mndw-option>
</mndw-select>
```

### Disabled option

```html demo
<mndw-select label="Connection">
  <mndw-option value="wired">Wired</mndw-option>
  <mndw-option value="wireless" disabled>Wireless (unavailable)</mndw-option>
</mndw-select>
```

### Rich option label

```html demo
<mndw-select label="Interface">
  <mndw-option value="lan"><mndw-icon name="settings"></mndw-icon> LAN <span>1 Gbps</span></mndw-option>
  <mndw-option value="wifi"><mndw-icon name="arrow-right"></mndw-icon> Wi-Fi 5 GHz</mndw-option>
</mndw-select>
```

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-select style="width: 12rem" size="sm" label="Small" value="lan">
    <mndw-option value="lan">LAN</mndw-option>
  </mndw-select>
  <mndw-select style="width: 12rem" size="md" label="Medium" value="lan">
    <mndw-option value="lan">LAN</mndw-option>
  </mndw-select>
</div>
```

## ARIA

ARIA is forwarded to the inner trigger button. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-labelledby`, `aria-label`, `label` property | Name the trigger, in that order, before an associated `<label>`. An authored `aria-labelledby` or `aria-label` replaces the `label` property as the name; the open panel's title and listbox name also fall back to an authored `aria-label`. |
| `aria-describedby`, `aria-description` | Describe the trigger; the referenced text is resolved and followed. A `<mndw-field>` hint or error around the select arrives this way. |
| `aria-keyshortcuts`, `aria-roledescription`, `aria-busy` | Copied. |
| `aria-invalid` | Wins over the `invalid` property and `required`; `<mndw-field error>` sets it. An empty `required` select is announced as invalid only after the person changed or left it, or the form was checked; see [required fields](/ui/field#required). |
| `aria-haspopup`, `aria-expanded` | Owned: the trigger always reports `listbox` and the open state; a host value is ignored. |

## Reference

`<mndw-select>` is form-associated. `size` accepts `sm` or `md` and defaults to `md`. Its properties are `value`, `placeholder`, `label`, `name`, `disabled`, `required`,
`invalid`, and `panelClass` (attribute `panel-class`). `value` is state and does not reflect; the authored `value`
attribute is the form-reset default. An empty or unmatched select is omitted from `FormData`; a disabled `<fieldset>`
disables it. A changed selection fires `input` then `change`; selecting the already selected option fires neither.
Read the current value from `event.currentTarget.value`. The inner trigger button carries the role, focus, and the
accessible name, so an external `<label for>` works. `<mndw-field>` treats `label` as the control's own name and
leaves its label hidden when that property is non-empty.

Opening the panel fires `mndwselectopen` (`MNDW_SELECT_OPEN_EVENT`). Closing it fires `mndwselectclose`
(`MNDW_SELECT_CLOSE_EVENT`) as the last event of the close, after `change` and after the select has moved focus back
to the trigger or, on Tab, to the next control. Neither event bubbles nor carries a detail. On an outside click focus
is on the trigger at close, and the host's `focusout` follows when the click moves focus elsewhere: treat `focusout`
with the panel closed as "left the select".

In Angular, use `MndwSelectValueAccessor` from `@mndw/ui-angular/forms`; it marks the control touched when focus leaves
the select, not when the panel opens, and supports `updateOn: 'blur'`. See the
[Angular forms guidance](/guides/ui-components#angular).

Before 0.5 these were `mndwinput`/`mndwchange`; see the
[upgrade guide](/guides/upgrading-to-0-5#native-input-and-change-events).

The select opens an anchored popover above `720px` and a full-width bottom sheet at or below that width. Presentation
is chosen when the panel opens; close and reopen after resizing across the breakpoint. Long option lists scroll inside
the panel. The select owns the panel and restores focus to its trigger after dismissal. In both modes, Tab closes the
panel and moves focus to the next tabbable control after the trigger (Shift+Tab: the previous one); Escape closes it
and restores focus to the trigger. On coarse pointers, options in the mobile sheet are at least 44 px high.

`<mndw-option>` provides declarative option data through reflected `value` and `disabled` attributes and supports rich
label content. Child text, nested markup, and option-attribute changes notify the select so it can refresh its options.
Rich option nodes are cloned into the panel; content is not parsed from an HTML string. The panel exposes `listbox` and
`option` parts, and the select exposes `trigger`, `value`, and `indicator` parts.

The internal `<mndw-select-panel>` is portaled and owned by the select. `panel-class` supplies a class name to the
overlay wrapper; it does not make a selector global. Define the global CSS selector for that class to style the
wrapper and panel parts. The overlay wrapper owns width and height bounds, while the panel owns its visual chrome and
nested `<mndw-scroll-area>` owns option scrolling. Without the host, a plain fixed-position panel is used. It exists
for tests and previews only. Using `@mndw/ui` on a page without the host is not supported for now.
