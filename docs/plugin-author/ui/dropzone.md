# `<mndw-dropzone>`

A dashed drop target for files, with a pictogram, a heading, a hint and a browse button. A drop and a pick from the
file dialog both emit one event with the files. It collects files only: it does not read them, filter them by type or
upload them, and it has no file list or progress.

## Examples

### Single file

```html demo
<mndw-dropzone
  accept=".zip"
  heading="Upload plugin"
  hint="Drag a ZIP archive here or"
  browse="Browse"
></mndw-dropzone>
```

### Several files, extra large

```html demo
<mndw-dropzone
  size="xl"
  multiple
  heading="Upload files"
  hint="Drag files here or"
  browse="Browse"
></mndw-dropzone>
```

### Disabled

```html demo
<mndw-dropzone disabled heading="Upload plugin" hint="Wait for the current upload" browse="Browse"></mndw-dropzone>
```

## Reference

| Attribute | Meaning |
| --- | --- |
| `accept` | Passed to the file dialog as its `accept` filter. A drop is not filtered; validate the files you receive. |
| `multiple` | Allow several files. Without it only the first dropped or picked file is kept. |
| `disabled` | No picker, no drop, out of the tab order; the texts and the button dim. |
| `size` | `l` (default) or `xl`: more padding, a taller box and a larger radius. |
| `heading`, `hint`, `browse` | The three texts. The caller owns the language; an empty `heading` or `hint` is not shown. On touch screens the hint is hidden and the zone is smaller; the browse button stays. |
| `aria-label` | Overrides the accessible name, which is otherwise the heading, the hint and the browse text. An override should contain the visible heading and the browse text, so voice control can say what it sees. |

The attribute is `heading`, not `title`, because `title` on an element is the browser's native tooltip.

After a drop or a pick that yields at least one file, the element sets `files` and fires one native `change` event
(`bubbles: true`, not `composed`, no `input` event) from the host, like `<input type="file">`. Read the files from the
element: `files` is a read-only, frozen `File[]` holding the last pick or drop (empty before the first). A drop or pick
without files, or on a disabled box, changes nothing and fires nothing. After a pick the hidden input is reset, so the
same file can be chosen again. `open()` opens the file dialog from code, but browsers allow that only from a user
gesture (a click or key handler), not from a timer or after an `await`.

```js
dropzone.addEventListener('change', () => {
  const [file] = dropzone.files;
});
```

The whole box is one `role="button"` with `tabindex="0"`: a click, Enter or Space opens the file dialog. The visible
browse button repeats that action for the pointer only; it is inert, so there is one tab stop. While disabled the box
has `tabindex="-1"` and `aria-disabled="true"`. A drop on a disabled box is ignored, but the browser is still stopped
from opening the file. On touch screens (`hover: none` and `pointer: coarse`) the hint is hidden, the zone is smaller,
and the accessible name leaves the hidden hint out; the browse button stays.

Hover and drag-over use the accent border and `--mndw-info-bg`; keyboard focus uses `--mndw-focus-ring` for the border
and the kit's focus outline; disabled uses `--mndw-border` and `--mndw-surface` and dims the pictogram, heading and hint. Parts: `zone`, `input`, `content`,
`pictogram`, `instructions`, `heading`, `hint`, `browse`. The pictogram and the browse icon are `<mndw-icon>`, so the
host must supply `iconSpriteUrl` as for any icon.

## ARIA

ARIA is forwarded to the `role="button"` zone. See [ARIA on UI elements](/guides/ui-components#aria-on-ui-elements).

| Attribute | Behavior |
| --- | --- |
| `aria-label` | Overrides the name, which is otherwise the heading, the hint and the browse text. |
| `aria-describedby`, `aria-description` | Describe the zone; the name stays. |
| `aria-keyshortcuts`, `aria-roledescription`, `aria-busy` | Copied. |
| `role`, `tabindex`, `aria-disabled` | Owned: `aria-disabled` follows `disabled`. |
