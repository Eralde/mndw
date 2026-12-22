# `<mndw-button>`

Buttons support five visual variants and native button types.

## Examples

### Variants

```html demo
<mndw-button variant="primary">Primary</mndw-button>
<mndw-button variant="secondary">Secondary</mndw-button>
<mndw-button variant="ghost">Ghost</mndw-button>
<mndw-button variant="danger">Danger</mndw-button>
<mndw-button variant="raised">Raised</mndw-button>
```

### Disabled

```html demo
<mndw-button variant="primary" disabled>Save changes</mndw-button>
```

### With an icon

```html demo
<mndw-button variant="secondary"><mndw-icon name="settings"></mndw-icon>Settings</mndw-button>
```

### Icon only

```html demo
<mndw-button variant="ghost" aria-label="Settings"><mndw-icon name="settings"></mndw-icon></mndw-button>
```

### Toggle button

Set `aria-pressed="true"` on a button to show that a view is on, and `"false"` to show that it is off. Only `"true"`
changes the look; `"false"`, `"mixed"` and no attribute look like a plain button.

The button does not keep this state: your page owns it and sets the attribute again on every click. In the demo, the
ghost pair is on the left and the `raised` pair on the right; in each pair the first button starts on and the second
starts off. Click them to flip.

<script setup lang="ts">
import {mount} from '../.vitepress/theme/ui-demos/button.js';
</script>

<UiScriptDemo :mount="mount" />

<<< ../.vitepress/theme/ui-demos/button.ts

Use `raised` for on/off toggles that must read as pressed: unpressed it stands up from the surface with a border and a
shadow, and pressed it looks pushed in, with the icon in the accent color. Use `ghost` for quiet toolbars where a tint
is enough. Both fit a view that switches on and off in a tile toolbar. For a setting that has a label and sits in a
form, use a switch or a checkbox instead.

### Sizes

```html demo
<div style="display:flex;flex-wrap:wrap;gap:var(--mndw-space-2);align-items:center">
  <mndw-button size="sm">Small</mndw-button>
  <mndw-button size="md">Medium</mndw-button>
</div>
```

## Reference

`variant` accepts `primary`, `secondary`, `ghost`, `danger`, or `raised`; it defaults to `secondary`. `type` accepts
`button`, `submit`, or `reset` and defaults to `button`. `size` accepts `sm` or `md` and defaults to `md`. `disabled`
disables the control. `aria-pressed="true"` draws the pressed look in every variant. The inner native button exposes
`part="button"`; `aria-label` names it when its slotted content is only an icon.

On coarse pointers, the button part has a 44 px minimum width. Medium buttons follow the 44 px control height. Small
buttons keep their 40 px visual height and gain an invisible 44 px hit area; fine-pointer sizing stays unchanged.

`danger` is for destructive actions and uses a tinted `--mndw-danger-bg` background with `--mndw-danger` text and
border. It is not a solid fill; the palette does not define a validated contrast pair for a solid danger background.

The inner native button is in the shadow root. The component uses `ElementInternals` only to reach its containing
form: `type="submit"` calls `requestSubmit()` and `type="reset"` calls `reset()`. It contributes no name/value pair
and is not a native submitter. Use a native `<button>` when submitter data is required.

## ARIA

ARIA is forwarded to the inner native button. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label` | Names the button; without it the slotted content names it. |
| `aria-labelledby` | Names the button from the referenced elements. |
| `aria-describedby`, `aria-description` | Describe the button; the name stays the slotted content. |
| `aria-controls` | The controlled elements. |
| `aria-expanded`, `aria-pressed`, `aria-haspopup`, `aria-current`, `aria-disabled` | Copied. |
| `aria-keyshortcuts`, `aria-roledescription`, `aria-busy` | Copied. |
