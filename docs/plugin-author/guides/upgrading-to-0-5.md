---
prev:
  text: 'Upgrading 0.3 → 0.4'
  link: /guides/upgrading-to-0-4
next:
  text: 'Upgrading 0.5 → 0.6'
  link: /guides/upgrading-to-0-6
---

# Upgrading to 0.5

Version 0.5 adds typography roles and removes the old size tokens. It has breaking changes: `--mndw-text-xs`,
`--mndw-text-sm`, `--mndw-text-md`, `--mndw-text-lg` and `--mndw-leading` are gone, and `MNDW_SCALE.text` and
`MNDW_SCALE.leading` are replaced by `MNDW_SCALE.type`. Text in the host and in `@mndw/ui` is also a little larger.
It also replaces the value events of eight `@mndw/ui` elements; see [Native `input` and `change`
events](#native-input-and-change-events). It removes, renames, or makes internal the CSS classes that shared a name
with an element; see [Stop using classes that name an element](#stop-using-classes-that-name-an-element).
`<mndw-button>` loses its `ariaHaspopup` and `ariaControls` properties; see [Set `aria-haspopup` and `aria-controls`
as attributes](#set-aria-haspopup-and-aria-controls-as-attributes). `<mndw-scroll-area>` loses its `viewport` part;
see [`<mndw-scroll-area>` scrolls itself](#mndw-scroll-area-scrolls-itself). Programs that a backend runs by a bare name
come only from Entware; see [Programs come from Entware](#programs-come-from-entware).
The [package versioning guide](/guides/project-setup#package-versioning) explains how 0.x package ranges work.

Upgrade one version at a time and follow the upgrade guides in order; skipping versions is not guaranteed.

## Update package ranges

Change both SDK and UI packages to `^0.5.0`:

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.4.0",
    "@mndw/ui": "^0.4.0"
  }
}
```

```json
{
  "dependencies": {
    "@mndw/sdk": "^0.5.0",
    "@mndw/ui": "^0.5.0"
  }
}
```

An installed plugin built for SDK 0.4 shows the **Built for another SDK version** warning badge in **Settings → Plugins**
when the host provides SDK 0.5. The SDK version difference can show this badge even when the plugin uses no new APIs;
the plugin still loads, but may misbehave with this host. Rebuilding it with the new ranges removes the badge. A plugin that uses the typography roles needs a 0.5 host. On an
older host its `font: var(--mndw-type-…)` declarations are ignored, its `.mndw-type-*` classes do nothing, and the
text inherits the host's font.

A plugin that still uses a removed token keeps loading. The host no longer defines the token, so a declaration such as
`font-size: var(--mndw-text-sm)` is ignored and the text inherits its size and line height. A declaration with a
fallback, such as `var(--mndw-text-sm, 13px)`, uses the fallback. Replace the tokens as shown below.

## Replace the removed tokens

Each role sets a size, a line height and a weight together, so one `font` declaration replaces a size and a line
height. The [typography page](/ui/typography) describes every role.

| Removed | Use instead |
| --- | --- |
| `--mndw-text-xs` (11 px) | `caption` (12 px) for hints, badges and timestamps. `micro` (11 px) only for chart axes and legends |
| `--mndw-text-sm` (13 px) | `body` (14 px). `heading-3` when the text titles an area; `body` with `--mndw-weight-semibold` for labels and table headers |
| `--mndw-text-md` (14 px) | `body` |
| `--mndw-text-lg` (16 px) | `heading-2` for a title |
| `--mndw-leading` (1.4) | The line height of the role: `font: var(--mndw-type-<role>)` sets it. `--mndw-type-<role>-line-height` is for other properties, such as a `min-height` of two lines |

Raw values map the same way:

| Old value | Use |
| --- | --- |
| 13–14 px text | `body`, or `heading-3` when it titles an area |
| 11–12 px text outside charts | `caption` |
| 8–13 px axis and legend text in your own chart | `micro` |
| 11 px chart tooltip or empty state | `caption` |
| 18–24 px page title | `heading-1` |
| 15–16 px title | `heading-2` |
| 32 px large value | `metric`, or the [adaptive form](/ui/typography#large-values-that-scale-with-the-tile) |
| `em` fractions on text (`0.9em`, `0.85em`) | The matching role |
| `font-weight: 700` and other literals | `--mndw-weight-semibold` or `--mndw-weight-normal` |

Replace the declaration, not only the token:

```css
.status-widget .hint {
  font-size: var(--mndw-text-xs);
  line-height: var(--mndw-leading);
}
```

```css
.status-widget .hint {
  font: var(--mndw-type-caption);
}
```

Do not swap `var(--mndw-text-sm)` for `var(--mndw-type-body-size)` alone. That keeps the size and loses the role's
line height and weight.

The `font` shorthand resets the family, the weight and `font-variant-numeric`. Set `font-family`, a weight or
`tabular-nums` after it, not before.

## Read `MNDW_SCALE.type`

`MNDW_SCALE.text` and `MNDW_SCALE.leading` are removed. `MNDW_SCALE.type` holds the same values as the properties,
keyed by role:

```ts
import {MNDW_SCALE} from '@mndw/sdk/tokens';

const {size, lineHeight, weight} = MNDW_SCALE.type.body;
```

In 0.4 the same code read `MNDW_SCALE.text.sm` for the size and `MNDW_SCALE.leading` for the line height.

The values are rem strings, such as `'0.875rem'`, and the weight is a string, such as `'600'`. They are not pixel
numbers. Style text with the CSS properties where you can.

## Stop using classes that name an element

`@mndw/ui/styles.css` no longer defines a public class with the same name as a custom element. Use the element for
behavior and state, and a class only for looks.

| Old | Use instead |
| --- | --- |
| `.mndw-progress` | `<mndw-progress>`, without `value` for the indeterminate bar |
| `.mndw-field`, `.mndw-field__label`, `.mndw-field__hint`, `.mndw-field__error` | `<mndw-field>` with `label`, `hint`, and `error` |
| `.mndw-table` | `.mndw-simple-table` on a plain native table; `<mndw-table>` for the data grid |
| `.mndw-table--sticky-head` | `.mndw-simple-table--sticky-head` |

A leftover `.mndw-progress` div renders nothing while its markup still announces a busy progressbar; a leftover
`.mndw-table` is an unstyled native table; leftover `.mndw-field` markup keeps working for now.

The `.mndw-field` classes are internal to `<mndw-field>`: hand-built field markup is no longer supported and misses
the automatic label, description, and invalid-state wiring.

```html
<div class="mndw-field">
  <label class="mndw-field__label" for="network-name">Network name</label>
  <input id="network-name" />
</div>
```

```html
<mndw-field label="Network name">
  <mndw-input id="network-name"></mndw-input>
</mndw-field>
```

An indeterminate progress bar is `<mndw-progress>` without a finite `value`; it sets `role="progressbar"` and
`aria-busy` itself.

```html
<div class="mndw-progress" role="progressbar" aria-label="Applying update" aria-busy="true"></div>
```

```html
<mndw-progress label="Applying update"></mndw-progress>
```

For a static table, rename the class. Native `aria-sort` keeps communicating the sort state.

```html
<table class="mndw-table mndw-table--sticky-head">
```

```html
<table class="mndw-simple-table mndw-simple-table--sticky-head">
```

## Native `input` and `change` events

The eight value elements `<mndw-checkbox>`, `<mndw-switch>`, `<mndw-select>`, `<mndw-segmented>`,
`<mndw-radio-group>`, `<mndw-input>`, `<mndw-textarea>`, and `<mndw-slider>` now fire native `input` and `change`
events. Read `.value`, or `.checked` and `.indeterminate` for a checkbox, from the element. The removed
`mndwinput`/`mndwchange` events and detail types are:

- `MndwCheckboxChangeDetail`
- `MndwSwitchChangeDetail`
- `MndwSelectChangeDetail`
- `MndwSegmentedChangeDetail`
- `MndwRadioGroupChangeDetail`
- `MndwInputChangeDetail`
- `MndwTextareaChangeDetail`
- `MndwSliderChangeDetail`
- `MndwSliderInputDetail`

Replace event handlers as shown:

| Framework | Before | After |
| --- | --- | --- |
| Vue | `@mndwchange="onChange"` | `@change="onChange"` or `v-model="value"` |
| Svelte | `onmndwchange={onChange}` | `onchange={onChange}` |
| Angular | `(mndwchange)="f($event)"` | `(change)="f($event)"` |

In Angular, replace `ngDefaultControl` on `<mndw-select>` with `MndwSelectValueAccessor` from
`@mndw/ui-angular/forms`, so the control is not touched when the panel opens and `updateOn: 'blur'` works.

Use the element's current value in each handler. In Svelte, take an `Event`, import `MndwSelect` from `@mndw/ui`, and
read `(event.currentTarget as MndwSelect).value`. In Angular, take an `Event` and read `event.currentTarget`. Vue can
use `@change` or `v-model` on value elements. For checkbox and switch, use `:checked` with `@change`;
`type="checkbox"` + `v-model` is also supported, but the type attribute is required. Without it, Vue does not track
`.checked` and overwrites the element's form `.value`.

Text fields fire `input` as text changes and `change` on commit. The slider fires `input` as its value changes and
`change` on commit. Checkbox, switch, select, segmented, and radio group fire `input` then `change` together when the
value changes. Selecting the already selected option in `<mndw-select>` fires neither event.

Native `change` bubbles but is not composed, so it does not cross a shadow root. `input` is composed. A listener on a
wrapper also hears bubbling events from controls inside it; when handling a control directly, read from
`event.currentTarget`, and use `event.target` to identify a nested control in a delegated handler.

## Tabs fire `mndwtabchange`

`<mndw-tabs>` now emits `mndwtabchange`. Rename the listener and keep reading the selected tab id from
`event.detail.value`:

| Framework | Before | After |
| --- | --- | --- |
| Vue | `@mndwchange="onTabChange"` | `@mndwtabchange="onTabChange"` |
| Svelte | `onmndwchange={onTabChange}` | `onmndwtabchange={onTabChange}` |
| Angular | `(mndwchange)="onTabChange($event)"` | `(mndwtabchange)="onTabChange($event)"` |

Rename the detail type from `MndwTabsChangeDetail` to `MndwTabChangeDetail`. The event does not bubble, so move
listeners on an ancestor onto the `<mndw-tabs>` element. ArrowLeft, ArrowRight, Home, and End pressed in a field
inside a panel now stay in that field.

## Set `aria-haspopup` and `aria-controls` as attributes

`<mndw-button>` no longer has the `ariaHaspopup` and `ariaControls` properties. Search your plugin for
`ariaHaspopup` and `ariaControls`, and set the `aria-haspopup` and `aria-controls` attributes instead:

<!-- docs-check: skip -->
```ts
const button = document.createElement('mndw-button');

button.ariaHaspopup = 'menu';
button.ariaControls = 'network-menu';
```

```ts
const button = document.createElement('mndw-button');

button.setAttribute('aria-haspopup', 'menu');
button.setAttribute('aria-controls', 'network-menu');
```

In a template, bind the attribute: `:aria-controls="menuId"` in Vue, `aria-controls={menuId}` in Svelte, and
`[attr.aria-controls]="menuId"` in Angular. Markup that already sets the attributes, such as
`<mndw-button aria-haspopup="menu">`, keeps working. `ariaLabel`, `ariaExpanded` and `ariaPressed` are no longer
properties of `<mndw-button>` either; the browser's own properties of the same name set the attribute, so code that
assigns them keeps working.

`<mndw-button>`, `<mndw-input>`, `<mndw-textarea>` and `<mndw-dropzone>` now pass the same list of ARIA attributes to
their inner control. In 0.4 the button passed only `aria-label`, `aria-expanded`, `aria-pressed`, `aria-haspopup` and
`aria-controls`, and dropped the rest. It now also passes `aria-labelledby`, `aria-describedby`, `aria-description`,
`aria-current`, `aria-disabled`, `aria-keyshortcuts`, `aria-roledescription` and `aria-busy`. Check these attributes
on your buttons: they did nothing before and now reach screen readers. `aria-labelledby` replaces the button's own
content as its name.

Id references such as `aria-describedby` and `aria-controls` now work across the shadow boundary. Ids are looked up in
the element's own tree: the document, or the shadow root the element sits in. A referenced element added later is
picked up. Attributes outside the list are still not passed on. The table in
[ARIA on UI elements](/guides/ui-components#aria-on-ui-elements) lists them per element.

## `<mndw-scroll-area>` scrolls itself

`<mndw-scroll-area>` no longer has an inner `viewport` part. The element itself is the scrolling box: `scrollTop`,
`scrollTo()`, `scroll` events, the wheel and the keyboard all work on the element. Search your plugin for
`::part(viewport)` and for code that finds `[part="viewport"]` in the element's shadow root. Move those styles and
calls to the element:

```css
.client-list::part(viewport) {
  padding-block: 0.5rem;
  overscroll-behavior: contain;
}
```

```css
.client-list {
  padding-block: 0.5rem;
  overscroll-behavior: contain;
}
```

<!-- docs-check: skip -->
```ts
const area = container.querySelector('mndw-scroll-area');
const viewport = area?.shadowRoot?.querySelector('[part="viewport"]');

viewport?.scrollTo({top: 0});
```

```ts
const area = container.querySelector('mndw-scroll-area');

area?.scrollTo({top: 0});
```

`viewportElement` still exists and returns the element itself, so code that uses it keeps working.

The `overscroll="auto|contain|none"` attribute sets the element's `overscroll-behavior`; `auto` leaves it to your CSS.
By default the element scrolls vertically and clips content that is too wide, as in 0.4; `axis="both"` scrolls both
ways. The `scrollbar`, `track` and `thumb` parts remain, once per axis. Touch screens and forced colors show the
browser's own bar.

The element is always `display: block`, and page CSS cannot hide it: use the `hidden` attribute. In 0.4 it was a flex
column. Put a `flex` or `grid` layout on one plain child, not on the element.

To draw the same bar on a scroller you own, call `attachScrollbar(element, {overscroll})` from `@mndw/ui`. It returns
the function that removes the bar. The framework packages wrap it: the `scrollbar()` attachment in
`@mndw/ui-svelte`, `v-mndw-scrollbar` in `@mndw/ui-vue`, and the `mndwScrollbar` directive in `@mndw/ui-angular`. It
works on a `div`, `main`, `nav`, `section` or `aside`. For a `<textarea>` or a third-party scroller, use the
`.mndw-scrollbar` class from `@mndw/ui/styles.css`.

```ts
import {attachScrollbar} from '@mndw/ui';

const list = document.createElement('div');

list.style.overflowY = 'auto';
container.append(list);

const detach = attachScrollbar(list, {overscroll: 'contain'});
```

Call `detach()` when you remove the element.

A widget now mounts into a `.mndw-grid-tile__mount` element inside the tile body, not into the tile body itself.
A widget root with `height: 100%` still fills the body. The tile body's padding is `--mndw-tile-inset`, so a widget
that scrolls an inner element can put that element's bar on the tile's edge; see
[Scrolling inside a dashboard tile](/ui/scroll-area#scrolling-inside-a-dashboard-tile).

## Programs come from Entware

A program that a backend runs by a bare name now comes only from Entware: from `/opt/sbin`, `/opt/bin`, `/opt/usr/sbin`
and `/opt/usr/bin`, in that order. Firmware 6.0 ships its own `traceroute` and `ping` under the usual names, with other
options, and a firmware update may change them; Entware's tools keep their options.

- Lua, Nim, C and C++ backends: an `exec:` bare name is looked up only in those directories. A program Entware does not
  have fails with `not_found`, and the message says to install it with opkg. Before, the name was looked up on `mndwd`'s
  `PATH`, firmware directories first.
- Go service backends and exec routes get `PATH=/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin`, so their own
  `exec.Command("ping")` or a script's bare `ping` finds Entware's. Before, they inherited `mndwd`'s `PATH`, firmware
  directories first. A script's bare `cat`, `sed` or `awk` now comes from Entware's busybox.
- `mndw dev --ssh` looks programs up in the same directories on the router. Without `--ssh`, programs still run on your
  computer with your own `PATH`.

A backend that relied on a firmware program must call it by its absolute path, from a script in its own `backend/` for a
hosted backend, or install the Entware package that provides it.

## Check behavior changes

**Internal helpers leave the `@mndw/ui` types.** Focus-trap, popover-positioning, locale-controller and
generated-label helpers are no longer in the published type declarations, and `@mndw/ui/test-geometry` is
gone. They still exist at runtime but are not supported. Use `computeTooltipCoords` for custom tooltip
bubbles, and `mndwIconHref`/`subscribeMndwIconSprite` for icons in your own SVG.

**Text is 14 px.** `@mndw/ui` components default to 14 px text on a 20 px line (was 13 px), so table rows, menu
options and textareas get a few pixels taller. Field hints and errors, badges and tooltips are 12 px. Table headers and
captions are semibold. Control heights do not change.

**The host sets the page text.** The host page text is 14 px on a 20 px line (was the browser's 16 px), and plugin light
DOM inherits it. Check any text you did not size: it now follows the body role.

**Set `line-height` with any `font-size`.** The inherited line height is a fixed 20 px, not a multiple of the font
size. Prefer `font: var(--mndw-type-<role>)`. On a part, such as `mndw-button::part(button)`, a `font` shorthand resets the
component's semibold weight; put the role on the host element instead. See
[Use a role in CSS](/ui/typography#use-a-role-in-css).

**Headings follow the roles.** Bare `h1` to `h4` take the heading roles: `h1` is `heading-1`, `h2` is `heading-2`,
and `h3` and `h4` are `heading-3`. The tile title is an `h2`, so headings in a widget start at `h3`. A page keeps a
visible `h1`. A page that used `h2` for its title should switch to `h1`; `mndw create` starter pages already do. See
[Headings](/ui/typography#headings) and the [plugin anatomy guide](/guides/plugin-anatomy).

**Charts.** `<mndw-line-chart>` and `<mndw-bar-chart>` take an optional `axisFormatter` for the value-axis labels; the
tooltip keeps `valueFormatter`. Chart axis text is 11 px at every size. The plot makes room for the widest axis label,
and labels that do not fit are left out. Sparkline and heat-strip tooltips and empty states are 12 px (was 11) and their
axes 11 px (was 10).

`<mndw-line-chart>` labels its zero value tick like any other (it was left blank). On short charts the zero label and
the first time label can meet in the bottom-left corner; shorten the labels with `axisFormatter` if they do.

**Large values.** A widget value that should scale with its tile uses the adaptive form: a `clamp` from the body size to
the metric size, with a unitless line height. It needs a size container around it, or `container-type: inline-size` and
`cqw` when the box has no definite height. The iperf gauge value now scales this way (14–28 px). See
[Large values that scale with the tile](/ui/typography#large-values-that-scale-with-the-tile).

**Examples.** The example plugins and the `rci-device-name-widget` tutorial set their text with the typography roles.
Compare them with your plugin if you started from one.
