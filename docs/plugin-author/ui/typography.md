# Typography

mndw has one scale of seven text roles. A role is a size, a line height and a weight that always go together. The
body text is 14 px (0.875rem on a 16 px root) on a 20 px line. Use a role instead of a font size.

Roles come as CSS custom properties and as classes. Import `@mndw/sdk/tokens.css` for the properties and
`@mndw/ui/styles.css` for the classes. The host imports both, so plugin CSS can use them directly.

## The scale

<div class="type-scale">

| Role | Property | Size | Line height | Weight | Use |
| --- | --- | --- | --- | --- | --- |
| `heading-1` | `--mndw-type-heading-1` | 1.25rem (20 px) | 1.75rem (28 px) | 600 | Page title |
| `heading-2` | `--mndw-type-heading-2` | 1rem (16 px) | 1.5rem (24 px) | 600 | Section titles of a page, dialog titles, empty-state titles |
| `heading-3` | `--mndw-type-heading-3` | 0.875rem (14 px) | 1.25rem (20 px) | 600 | Text that titles an area: tile titles, subsections, widget headings |
| `body` | `--mndw-type-body` | 0.875rem (14 px) | 1.25rem (20 px) | 400 | Running text, controls, table cells. This is the default |
| `caption` | `--mndw-type-caption` | 0.75rem (12 px) | 1rem (16 px) | 400 | Hints, badges, timestamps, status lines, chart tooltips and empty states |
| `micro` | `--mndw-type-micro` | 0.6875rem (11 px) | 1rem (16 px) | 400 | Chart axes and chart legends only |
| `metric` | `--mndw-type-metric` | 1.75rem (28 px) | 2rem (32 px) | 600 | Large values in widgets: counters, gauges, the clock |

</div>

Each property is a `font` shorthand: `--mndw-type-body` is `400 0.875rem/1.25rem var(--mndw-font-sans)`. The three
parts are also available as `--mndw-type-<role>-size`, `--mndw-type-<role>-line-height` and
`--mndw-type-<role>-weight`. The sizes are rem values, so they follow the root font size.

The font families (`--mndw-font-sans`, `--mndw-font-mono`) and the weights (`--mndw-weight-normal`,
`--mndw-weight-semibold`) stay separate tokens. The `--mndw-text`, `--mndw-text-subtle` and `--mndw-text-muted` color
tokens are not sizes and keep their names.

## Samples

Each row shows one role, set with its class from `@mndw/ui/styles.css`. The table takes `mndw-type-body`, the role
that plugin content inherits in the host, so the header and the role names have the host's body size.

```html demo
<table class="mndw-simple-table mndw-type-body">
  <thead>
    <tr><th scope="col">Role</th><th scope="col">Sample</th></tr>
  </thead>
  <tbody>
    <tr><th scope="row" class="mndw-type-mono">heading-1</th><td class="mndw-type-heading-1">Network overview</td></tr>
    <tr><th scope="row" class="mndw-type-mono">heading-2</th><td class="mndw-type-heading-2">Wi-Fi settings</td></tr>
    <tr><th scope="row" class="mndw-type-mono">heading-3</th><td class="mndw-type-heading-3">Connected clients</td></tr>
    <tr>
      <th scope="row" class="mndw-type-mono">body</th>
      <td class="mndw-type-body">The router applies the changes after you save them.</td>
    </tr>
    <tr><th scope="row" class="mndw-type-mono">caption</th><td class="mndw-type-caption">Updated 2 minutes ago</td></tr>
    <tr><th scope="row" class="mndw-type-mono">micro</th><td class="mndw-type-micro">12:00 · 12:15 · 12:30 · 12:45</td></tr>
    <tr><th scope="row" class="mndw-type-mono">metric</th><td class="mndw-type-metric">128.4</td></tr>
  </tbody>
</table>
```

## Choose a role

- `body` is the default. Use another role only for one of the uses in the table.
- The smallest text in a UI is `caption` (12 px). Use `micro` for chart axes and legends only.
- For emphasis inside text, use `font-weight: var(--mndw-weight-semibold)`. Do not use a heading role for it.
- Use `heading-3` only for text that titles an area. Field labels, table headers and button text are `body` with
  `--mndw-weight-semibold`.
- A page has one `heading-1`. A widget does not use `heading-1` or `heading-2`; see [Headings](#headings).
- Use `metric` for the one large value of a widget, not for running text.

A role sets the font and nothing else. Margins and colors stay in your CSS.

## Use a role in CSS

Set the whole role with the `font` shorthand:

```css
.status-widget .title {
  font: var(--mndw-type-heading-3);
}

.status-widget .hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
```

Plugin content inherits the host's `body` role: 14 px on a 20 px line. Set a role only where the text differs from the
body.

Keep three rules in mind.

**Set `line-height` together with `font-size`.** The inherited line height is a fixed 20 px, not a multiple of the
font size. A bare `font-size` gives cramped lines when the text grows and loose lines when it shrinks. Prefer the
`font` shorthand with a role. If you need a custom size, set the line height next to it.

**Put the other font properties after the shorthand.** `font: var(--mndw-type-body)` resets the family, the weight
and `font-variant-numeric`. Set `font-family: var(--mndw-font-mono)`, a weight, or `font-variant-numeric:
tabular-nums` on the next lines:

```css
.status-widget .speed {
  font: var(--mndw-type-body);
  font-family: var(--mndw-font-mono);
  font-weight: var(--mndw-weight-semibold);
  font-variant-numeric: tabular-nums;
}
```

**Do not use the `font` shorthand on a `::part()`.** `mndw-button::part(button)` keeps the component's own
semibold weight, and `mndw-segment::part(segment)` keeps the selected segment's semibold. A `font:` shorthand on the
part resets it, and `font: inherit` on the part resets the weight in the same way. Put the role on the host element instead; the parts inherit the size and the line
height:

```css
.status-widget mndw-button {
  font: var(--mndw-type-caption);
}
```

## Use a role as a class

`@mndw/ui/styles.css` has a `.mndw-type-<role>` class per role. Each class sets `font: var(--mndw-type-<role>)` and
nothing else. Classes style light DOM: host and plugin markup. They do not reach into the shadow roots of `@mndw/ui`
elements; components use the properties there.

```html demo
<div>
  <p class="mndw-type-heading-1">Heading 1: page title</p>
  <p class="mndw-type-heading-2">Heading 2: dialog or section title</p>
  <p class="mndw-type-heading-3">Heading 3: title of an area</p>
  <p class="mndw-type-body">Body: running text, controls and table cells.</p>
  <p class="mndw-type-caption">Caption: a hint, a badge or a timestamp.</p>
  <p class="mndw-type-micro">Micro: chart axes and legends only.</p>
  <p class="mndw-type-metric">128.4</p>
</div>
```

The class sets the look, not the meaning. Choose the element for the document outline and add the class for the
look: `<h3 class="mndw-type-heading-3">`, not a `<div>` with a heading class.

### Modifiers

Two classes change one font property without changing the role:

- `.mndw-type-mono` sets `font-family: var(--mndw-font-mono)`.
- `.mndw-type-numeric` sets `font-variant-numeric: tabular-nums`, so digits line up in a column.

They come after the role classes in the stylesheet, so they work together with a role:

```html demo
<p class="mndw-type-caption mndw-type-mono">192.168.1.1</p>
<p class="mndw-type-body mndw-type-numeric">1 234 567</p>
```

`.mndw-type-metric` already sets tabular numbers. In CSS, `font: var(--mndw-type-metric)` does not: the shorthand
resets `font-variant-numeric`, so add `font-variant-numeric: tabular-nums` after it.

## `@mndw/ui` components

`@mndw/ui` elements take the `body` role: 14 px text on a 20 px line, family included. Weight, style and tabular
figures come from the surrounding text, so a checkbox inside a semibold label stays semibold. Control heights do not
change.

An element that gets its own `font-size`, such as a 1.125rem gear `mndw-button` in a widget header, needs
`line-height: 1` next to it. The glyph then stays centered in the control.

## Headings

Tag levels follow the page outline, and the role follows the level. The host maps bare `h1` to `heading-1`, `h2` to
`heading-2`, and `h3` and `h4` to `heading-3`. The browser's own heading sizes do not apply.

- A page plugin has no host heading above it. Give the page one visible `h1`.
- The host draws a widget's tile title as an `h2`. Headings inside a widget start at `h3`.
- Do not skip levels. Use `h4` for a fourth level; it looks like `heading-3`.

The [plugin anatomy guide](/guides/plugin-anatomy) states the same rules for pages and widgets.

## Charts

Chart text is fixed at `micro` at every size. Tooltips and empty states are `caption`. Charts leave room for the
widest axis label and drop labels that do not fit. Pass an `axisFormatter` to shorten the value-axis labels; see
[`<mndw-line-chart>`](/ui/line-chart) and [`<mndw-bar-chart>`](/ui/bar-chart).

## Large values that scale with the tile

A fixed `metric` can be too large for a small tile. A value that adapts to its tile stays between the `body` and the
`metric` size:

```css
.gauge {
  position: absolute;
  inset: 0;
  container-type: size;
}

.gauge .value {
  /* type-exception: adaptive-metric */
  font-size: clamp(var(--mndw-type-body-size), 8cqmin, var(--mndw-type-metric-size));
  font-weight: var(--mndw-type-metric-weight);
  line-height: 1.15;
  font-variant-numeric: tabular-nums;
}
```

The line height is the unitless `1.15`, not the 2rem of the role, so the line follows the font size. The box fills
its parent with `position: absolute; inset: 0`, so the parent must be positioned and fill the tile.

`cqmin` resolves against the nearest ancestor with `container-type: size`. Without one it falls back to the viewport,
and the clamp stays at 28 px. That ancestor needs a definite height, which `position: absolute; inset: 0` gives it. A box with `height: 100%` has
one only when its parent does. When the height comes only from `min-height`,
for example a tile body with `height: auto` on narrow screens, Chrome resolves `cqh` and `cqmin` against 0 and the
value sits on the 14 px floor. In that case size the value by width: set `container-type: inline-size` on the box and
use `cqw`:

```css
.clock {
  container-type: inline-size;
}

.clock .time {
  /* type-exception: adaptive-metric */
  font-size: clamp(var(--mndw-type-body-size), 13cqw, var(--mndw-type-metric-size));
  font-weight: var(--mndw-type-metric-weight);
  line-height: 1.15;
  font-family: var(--mndw-font-mono);
  font-variant-numeric: tabular-nums;
}
```

Choose the `cqw` factor so that the longest value fits the width. The clock uses 13cqw: a 12-character time in the mono
font (about 0.6 em per character) then stays inside the box.

## Exceptions

The roles cover every text size in mndw. Three cases need a size of their own. The mndw repository checks its own
sources with `pnpm lint:type`, and each of these cases carries a marker comment that names the kind:

| Marker | Allows |
| --- | --- |
| `type-exception: icon` | A `font-size` (and `line-height`) that sizes an icon or a glyph button, for example `mndw-icon` or a gear or close button. Set `line-height: 1` with it |
| `type-exception: adaptive-metric` | The adaptive `metric` clamp with its unitless line height |
| `type-exception: svg-scaled` | A `font-size` in viewBox units inside an SVG that scales as a whole. It is not 12 px on screen, so it is not a role |

The check accepts these without a marker: `font-size: inherit`, `font-size: 0`, `line-height: inherit`, `line-height: 0`, and a `font`
value of `inherit` or a role. A `font-weight` must be `inherit`, `normal` or a `--mndw-weight-*` token. A part token
such as `--mndw-type-body-size` may set a `font-size`, `line-height` or `font-weight` only under a marker, so that a
size cannot lose its line height and weight. Other properties may use the part tokens freely, for example a
`min-height` of two body lines.

A marker goes in a comment of the file's syntax (`/* */`, `//` or `<!-- -->`). One marker covers:

- the line it is on, or the next line when the marker stands alone;
- the rest of the element's start tag, when that line opens one;
- the following lines made only of `font-*` and `line-height` declarations of the same rule. A `font-style`,
  `font-variant` or `font-family` line does not end the run. The first other declaration does;
- a `style="…"` attribute in the start tag that the marked line opens, or a one-line style string.

In a multi-line style string, keep the font declarations together right after the marker. A declaration of another
property between them ends the run, and the font declarations after it are not covered.

An SVG attribute cannot hold a comment, so put the marker on the line above it, or move the size into CSS. A marker
that covers no off-role font declaration is an error, and so is an unknown kind.

Plugin projects made by `mndw create` do not run this check. Follow the same rules in them: a role for text, a marker
comment for the rare exception.
