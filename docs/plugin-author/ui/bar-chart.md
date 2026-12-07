# `<mndw-bar-chart>`

This chart shows per-minute traffic using fixed epoch-millisecond samples. Bars occupy positional slots, so the chart does not require a time-domain property.

## Examples

<script setup lang="ts">
import {mount} from '../.vitepress/theme/ui-demos/bar-chart.js';
</script>

<UiScriptDemo :mount="mount" />

<<< ../.vitepress/theme/ui-demos/bar-chart.ts

## Reference

Assign `MndwChartPoint[]` to the `points` property. Each point has an epoch-millisecond `time` and numeric `value`;
the ordered points become positional band slots, with no time-domain property. `points` and formatter callbacks are
property-only; replace the array with a new reference when data changes. `*Props` interfaces are optional assignment
bags, while initialized elements expose defaults such as `points = []` and `color = 'accent'`.

`color` accepts `accent`, `success`, `warning`, or `muted`; invalid runtime values fall back to `accent`. Values
default to locale-aware numbers and the Y domain uses a rounded ceiling based on the data. Set `valueDomain` to
control the minimum and maximum; set `valueFormatter(value)` to customize values. For network speed in a plugin, set
`valueFormatter` to the translator's `formatSpeed` (bits per second; "1.5 Kb/s", "1,5 кбит/с") and
`valueDomain = {min: 0, max: getSpeedUpperLimit(maxValue)}`; the helper keeps the existing 5000 minimum. Svelte passes
`$translator.formatSpeed`; Angular and vanilla code wrap it, `(value) => translator.formatSpeed(value)`, and
build a new function when the locale changes, because the chart redraws its labels only when the formatter
reference changes. `timeFormatter(epochMs)` customizes time labels. The host has
`role="img"`; an authored `aria-label` wins, otherwise the name uses `value-label` or neutral `Values`. The
`container`, `plot`, `grid`, `axis`, `tooltip`, and `empty` parts are available for styling. Tooltips stay local to
the plot; data redraw clears stale tooltip state until the pointer moves again. On touch screens a tap or a
horizontal drag shows the tooltip, it stays until you tap outside the chart, and a vertical swipe scrolls the page.
Import `getSpeedUpperLimit` from `@mndw/ui` for speed charts. `@mndw/ui` also exports `formatSpeed`, which always
returns English labels; plugins use the translator's `formatSpeed` instead.

`axisFormatter(value)` (property-only, optional) formats the Y-axis labels only; without it the axis uses
`valueFormatter`, and the default tooltip and the generated `aria-label` always use `valueFormatter`. Axis text is 11 px
at every size and the chart reserves as much room left of the bars as the widest label needs, so long labels shift the
plot instead of being cut. There is no automatic compaction: pass a shorter `axisFormatter` when the axis should be
narrower. Labels that would not fit the chart's height, and time labels that would overlap, are left out.

`tooltipFormatter(context)` is a property-only callback with the bar's `time` and one raw sample (`seriesId: 'value'`).
Return `{title?, rows}` to replace the tooltip, or `null` to hide it while keeping the hover band. An omitted title
uses `timeFormatter(time)`. Formatter errors are logged and fall back to the default tooltip.
