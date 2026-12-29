# `<mndw-scroll-area>`

A scrolling box that draws mndw's thin scrollbar when its content overflows.

## Examples

### Fixed-height content

```html demo
<mndw-scroll-area style="height: 180px; width: min(100%, 420px)">
  <div style="padding: 12px">
    <p>Connected clients</p>
    <p>Living room display · 192.168.1.24</p>
    <p>Work laptop · 192.168.1.31</p>
    <p>Phone · 192.168.1.42</p>
    <p>Media player · 192.168.1.55</p>
    <p>Printer · 192.168.1.68</p>
    <p>Tablet · 192.168.1.77</p>
  </div>
</mndw-scroll-area>
```

## Reference

The element itself is the scrolling box. The wheel, the keyboard, touch, `scroll` events, `scrollTop` and
`scrollTo()` all work on the element as on any native scroller. Only the bar is drawn; it is `aria-hidden`. Touch
screens and forced colors show the browser's own bar instead.

Give the element a `height`, or a `max-height` for a box that grows up to a limit. By default it scrolls vertically
and clips content that is too wide. `axis="both"` scrolls both ways. These are only defaults: `overflow` in your CSS
wins, and the bars follow the computed `overflow-x` and `overflow-y`.

`overscroll="auto|contain|none"` sets the element's `overscroll-behavior`. `contain` stops a wheel at the end from
scrolling the page behind it. `auto`, the default, leaves the property to your CSS.

The element is always `display: block`, and page CSS cannot hide it: use the `hidden` attribute, or do not render it.
Its bar layer is an in-flow box, so put a `flex` or `grid` layout on one plain child, not on the element. When the
area is a region of its own, add `tabindex="0"`, an accessible name and `role="region"`: Safari does not focus a
scroller on its own.

The element is a containing block for absolutely positioned content. While the bar is attached, the element you pass to
`attachScrollbar` is one too. Absolute content inside is laid out against the scroller, so it stays with the scrolled
content and cannot grow a box outside the scroller. A tooltip, menu or popover that must hang outside the area has to
be `position: fixed` or live in the overlay layer.

The thumb is gray (`--mndw-scrollbar-thumb`, which is `--mndw-border`) at rest and takes the accent color
(`--mndw-scrollbar-thumb-hover`) under the pointer and while it is dragged. A browser that draws the bar itself with
`scrollbar-color` (Firefox, for the class `mndw-scrollbar`) keeps the gray: that property has no hover state.

Style the `scrollbar`, `track`, and `thumb` parts; there is one set per axis. Scrollbar variables are
`--mndw-scrollbar-size`, `--mndw-scrollbar-thumb`, `--mndw-scrollbar-thumb-hover`, `--mndw-scrollbar-track`,
`--mndw-scrollbar-radius`, and `--mndw-scrollbar-thumb-min-size` (default `1.5rem`). Generator defaults inherit from
ancestor overrides. The bar overlays the content. To keep room for it, add `var(--mndw-scrollbar-gutter, 0px)` to your
own inline-end padding; it is zero where the browser's bar is used.

Call `refresh()` after content changes that observers cannot see. `viewportElement` returns the element itself; it is
kept for code written for 0.4, where the viewport was an inner part. In a select panel, the panel forwards the same
parts and the nested scroll area owns option scrolling.

Before 0.5 the element scrolled an inner `viewport` part; see the
[upgrade guide](/guides/upgrading-to-0-5#mndw-scroll-area-scrolls-itself).

### The same bar on your own scroller

`attachScrollbar(element, {overscroll})` from `@mndw/ui` draws the same bar on a scroller you already own and returns
the function that removes it. It works on a `div`, `main`, `nav`, `section` or `aside`. The framework packages wrap
it:

| Package | Use |
| --- | --- |
| `@mndw/ui-svelte` | `<div {@attach scrollbar()}>` |
| `@mndw/ui-vue` | `<div v-mndw-scrollbar>`, with `vMndwScrollbar` |
| `@mndw/ui-angular` | `<div mndwScrollbar>`, with `MndwScrollbarDirective` |

For a `<textarea>` or a third-party scroller, add the `.mndw-scrollbar` class from `@mndw/ui/styles.css` to the
scrolling element. The [upgrade guide](/guides/upgrading-to-0-5#mndw-scroll-area-scrolls-itself) has an example.

### Scrolling inside a dashboard tile

A widget that keeps a header in place and scrolls an inner element draws that element's bar inside the tile's
padding. The host sets the tile body's padding as `--mndw-tile-inset`. Stretch the scroll area to the tile's edge by
that value plus your root's own padding, and give the same width back inside, so the bar sits on the tile's edge and
the content stays put:

```css
.my-widget__scroll { margin-inline-end: calc(-1 * (1rem + var(--mndw-tile-inset, 0px))); }
.my-widget__scroll > div { padding-inline-end: calc(1rem + var(--mndw-tile-inset, 0px)); }
```

Here `1rem` is the widget root's inline-end padding. A widget that lets the tile body scroll needs neither line: the
body already draws its bar on the tile's edge.
