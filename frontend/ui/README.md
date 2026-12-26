# @mndw/ui

Framework-agnostic custom elements for mndw plugins and host pages.

## Where it fits

| Piece | Comes from |
| --- | --- |
| Design tokens | `@mndw/sdk/tokens.css` and `@mndw/sdk/tokens`. Palette values are generated from `tooling/palette-core`; components consume the inherited `--mndw-*` custom properties. |
| Dialogs, sheets, and toasts | The host `OverlayService` from `@mndw/sdk`. `defineMndwUi({overlay})` adapts it for select panels; at 720 px and below modal and drawer overlays become bottom sheets, including plugin dialogs. Dialog chrome and toasts stay in the host. |
| Tooltips | `<mndw-tooltip>` in this package. Custom fixed-position bubbles use `computeTooltipCoords()` from the same entry point. |
| Table adapters | `@mndw/ui-svelte` (`svelteCell`), `@mndw/ui-vue` (`vueCell`), and `@mndw/ui-angular` (`mndwCell`). |

## Public helpers

Besides the elements and their types, the entry point publishes `formatSpeed` (English labels only; plugins use the
translator's `formatSpeed` for the interface language), `getSpeedUpperLimit`, `mndwIconHref`,
`subscribeMndwIconSprite`, `computeTooltipCoords`, and `attachReorder`. `attachReorder` adds pointer drag, keyboard
pick-up, move buttons, live announcements, and focus handling to a list you render. See the
[icon guide](https://eralde.github.io/mndw/ui/icon), the [tooltip guide](https://eralde.github.io/mndw/ui/tooltip),
and the [reorder guide](https://eralde.github.io/mndw/ui/reorder).

## Part of mndw

mndw is a modular web dashboard for Keenetic/Netcraze routers. Everything in it is a plugin: a dashboard widget or a full page. See [the plugin author site](https://eralde.github.io/mndw/).

## Registration

The host calls `defineMndwUi()` once because custom element registration is page-global. Plugins use the tags directly;
`@mndw/ui` is a host-provided shared dependency and is externalized when packing. Using it on a page without the host
is not supported for now. In tests and previews, pass `iconSpriteUrl` to `defineMndwUi` so `<mndw-icon>` can load the
SVG sprite; see [icon setup](https://eralde.github.io/mndw/ui/icon). Without the host, select and table menus use a
basic fallback panel meant for tests and previews.

## Element lifecycle

The host can move a live tile between containers without remounting its elements. Treat `disconnectedCallback()` as
temporary: if it releases child state, listeners, or observers, restore them in `connectedCallback()`. When restoration
needs a Lit update or slot reconciliation, call `requestUpdate()` on reconnect because moving a host does not guarantee
another `slotchange`.

## Styles

| Page | Summary |
| --- | --- |
| [CSS classes](https://eralde.github.io/mndw/ui/css-classes) | Global layout, status, form, and table styles. |
| [Typography](https://eralde.github.io/mndw/ui/typography) | Seven text roles as tokens and classes. |

## Components

| Component | Summary |
| --- | --- |
| [Reorder a list](https://eralde.github.io/mndw/ui/reorder) | `attachReorder`: pointer drag, keyboard pick-up, move buttons, and announcements for a list you render. |
| [`<mndw-accordion>`](https://eralde.github.io/mndw/ui/accordion) | Collapsible blocks, one or several open, with title, actions, and always-visible status slots. |
| [`<mndw-bar-chart>`](https://eralde.github.io/mndw/ui/bar-chart) | Timestamped positional bar chart. |
| [`<mndw-button>`](https://eralde.github.io/mndw/ui/button) | `variant` accepts `primary`, `secondary`, `ghost`, or `danger`; `type` accepts `button`, `submit`, or `reset`. |
| [`<mndw-checkbox>`](https://eralde.github.io/mndw/ui/checkbox) | Form-associated checkbox; fires native `input` and `change`, and a cancelable `mndwbeforechange` first. |
| [`<mndw-dropzone>`](https://eralde.github.io/mndw/ui/dropzone) | Dashed drop target with a browse button; a drop or a pick sets `files` and fires a native `change`. On touch screens the drag hint hides and the zone shrinks. |
| [`<mndw-empty-state>`](https://eralde.github.io/mndw/ui/empty-state) | Empty content with an optional icon, heading, explanation, and action slot. |
| [`<mndw-field>`](https://eralde.github.io/mndw/ui/field) | Light-DOM label, hint, and error wrapper. |
| [`<mndw-heat-strip>`](https://eralde.github.io/mndw/ui/heat-strip) | Compact utilization heat strip. |
| [`<mndw-help>`](https://eralde.github.io/mndw/ui/help) | Small round "?" button that shows its text in a tooltip on hover and focus. |
| [`<mndw-icon>`](https://eralde.github.io/mndw/ui/icon) | Renders a Lucide symbol from the shared sprite; host supplies `iconSpriteUrl`. |
| [`<mndw-input>`](https://eralde.github.io/mndw/ui/input) | Native input with delegated focus; fires native `input` and `change`. |
| [`<mndw-line-chart>`](https://eralde.github.io/mndw/ui/line-chart) | Timestamped multi-series line and area chart. |
| [`<mndw-progress>`](https://eralde.github.io/mndw/ui/progress) | `value`/`max` bar, or indeterminate without a value; role and ARIA live in `ElementInternals`. |
| [`<mndw-radio-group>`](https://eralde.github.io/mndw/ui/radio-group) | Radiogroup with slotted `<mndw-radio>` children; fires native `input` and `change`. |
| [`<mndw-scroll-area>`](https://eralde.github.io/mndw/ui/scroll-area) | Scrolls itself natively and draws mndw's thin scrollbar when content overflows. |
| [`<mndw-segmented>`](https://eralde.github.io/mndw/ui/segmented) | Radiogroup with slotted `<mndw-segment>` children; `layout="grid"` fills its container with two columns; fires native `input` and `change`. |
| [`<mndw-select>`](https://eralde.github.io/mndw/ui/select) | Slotted `<mndw-option>` children; fires native `input` and `change`. |
| [`<mndw-slider>`](https://eralde.github.io/mndw/ui/slider) | Numeric range with pointer drag; fires native `input` and `change`. |
| [`<mndw-sparkline>`](https://eralde.github.io/mndw/ui/sparkline) | Compact percentage bar chart. |
| [`<mndw-spinner>`](https://eralde.github.io/mndw/ui/spinner) | Busy indicator with a visible label and polite status announcement. |
| [`<mndw-status-dot>`](https://eralde.github.io/mndw/ui/status-dot) | State marker with a visible, localized fallback label. |
| [`<mndw-status-notice>`](https://eralde.github.io/mndw/ui/status-notice) | Info, warning, or error notice with message, details, and actions slots; only the message is announced. |
| [`<mndw-switch>`](https://eralde.github.io/mndw/ui/switch) | Immediate-effect toggle; fires native `input` and `change`, and a cancelable `mndwbeforechange` first. |
| [`<mndw-switchport>`](https://eralde.github.io/mndw/ui/switchport) | Decorative Ethernet, SFP, DSL, and combo port art; the caller owns the button. |
| [`<mndw-table>`](https://eralde.github.io/mndw/ui/table) | Framework-neutral table with properties for rows and columns; the column settings button sits in part `toolbar`, above the scrolling part `viewport`, so it stays visible; includes `<mndw-column-menu>`; `activate-on="row"` emits `mndwrowactivate` with the row key on a row click. |
| [`<mndw-tabs>`](https://eralde.github.io/mndw/ui/tabs) | Owns tab selection and ARIA for `<mndw-tab>` and `<mndw-tab-panel>`; scrolls horizontally when tabs do not fit. |
| [`<mndw-textarea>`](https://eralde.github.io/mndw/ui/textarea) | Native textarea with optional autosize; fires native `input` and `change`. |
| [`<mndw-tooltip>`](https://eralde.github.io/mndw/ui/tooltip) | Describes its first slotted element on hover and focus. |

## Read on

See the [UI components overview](https://eralde.github.io/mndw/ui/),
[Styling and UI](https://eralde.github.io/mndw/guides/styling-and-ui),
[Use UI components in Svelte, Vue and Angular](https://eralde.github.io/mndw/guides/ui-components), and
[Changes](https://eralde.github.io/mndw/changes).
