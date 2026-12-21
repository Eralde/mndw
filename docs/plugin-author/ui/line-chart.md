# `<mndw-line-chart>`

The line chart plots receive and transmit throughput on the same ten-minute time axis.
Its arrays and domain are assigned as DOM properties.

## Examples

<script setup lang="ts">
import {mount} from '../.vitepress/theme/ui-demos/line-chart.js';
</script>

<UiScriptDemo :mount="mount" />

<<< ../.vitepress/theme/ui-demos/line-chart.ts

### Framed chart

Add `frame` to put the scale maximum in the top border and align the time labels with the frame edges:

```html demo
<mndw-line-chart frame aria-label="Interface traffic"></mndw-line-chart>
```

## Reference

`series` is a property containing `MndwChartSeries[]`. Each series has an `id`, optional `label`, a color (`accent`,
`success`, `warning`, or `muted`), and timestamped `{time, value}` points. `time` is epoch milliseconds;
`MndwChartPoint` requires it. Set `domain` to `{start, end}` to control the displayed time range. `series`, `domain`,
and formatter callbacks are property-only; replace arrays with new references when data changes. `*Props` interfaces
are optional assignment bags, while initialized elements have concrete defaults.

Line values default to locale-aware numbers, and the Y domain uses a rounded ceiling based on the data. Set
`valueFormatter(value)` and `valueDomain` to opt into units such as network speed; `getSpeedUpperLimit(max)` keeps
the existing 5000 minimum for speed axes. For example, set `valueFormatter` to the translator's `formatSpeed` (bits
per second; "1.5 Kb/s", "1,5 кбит/с") and `valueDomain = {min: 0, max: getSpeedUpperLimit(maxValue)}`. Svelte passes
`$translator.formatSpeed`; Angular and vanilla code wrap it, `(value) => translator.formatSpeed(value)`, and build a
new function when the locale changes, because the chart redraws its labels only when the formatter reference changes.
`timeFormatter(epochMs)` customizes time labels. Use `value-label` and `empty-label` for chart text.

`axisFormatter(value)` (property-only, optional) formats Y-axis labels and the frame maximum; without it both use
`valueFormatter`, and the default tooltip and generated `aria-label` always use `valueFormatter`. Axis text is 11 px
at every size and the chart reserves as much room left of the plot as the widest label needs, so long labels shift the
plot instead of being cut. There is no automatic compaction: pass a shorter `axisFormatter` (for example `1.2 Gb/s` for
the axis against `1 234 567 890 b/s` in the tooltip) when the axis should be narrower. Labels that would not fit the
chart's height are left out together with their grid lines, so a short chart shows fewer ticks. The two time labels stay
inside the chart, and one of them is dropped when they would overlap.

`frame` is a reflected boolean attribute and property. It draws a dashed plot border with the maximum value in a gap
at the top left. The time labels sit inside the bottom corners, and the frame uses the full chart width. In this mode,
`valueTicks` (`value-ticks`) and `valueAxis` (`value-axis`) do not affect the chart.

Without `frame`, `valueTicks` (`value-ticks`) sets how many Y-axis grid lines and labels d3 generates before the chart
drops the ones that do not fit. d3 rounds the values, so 5 on a 0–100 domain gives 0, 20, 40, 60, 80, and 100 when
there is room for them. Values below 1 and non-finite values fall back to the width default: 2 in the narrow layout
and 4 otherwise.
`valueAxis` (`value-axis`, reflected) draws the Y-axis line together with its tick marks; horizontal grid lines stay
dashed. The script demo above sets both properties.

The chart has `role="img"`; an authored `aria-label` wins, otherwise its accessible name uses each series' `label` or
`id`. The `container`, `plot`, `frame`, `frame-label`, `grid`, `axis`, `tooltip`, and `empty` parts are available for
styling. Tooltips stay local to the plot; a data redraw replays the visible tooltip at the last pointer position with
the new data, both for a tooltip following the mouse and for one pinned by touch. On touch screens, a tap or a
horizontal drag shows the tooltip, it stays until you tap outside the chart, and a vertical swipe scrolls the page.
Import `getSpeedUpperLimit`
from `@mndw/ui` for speed axes. `@mndw/ui` also exports `formatSpeed`, which always returns English labels; plugins use
the translator's `formatSpeed` instead.

`tooltipFormatter(context)` is a property-only callback. It receives hovered `time` and raw `samples` for each series
with finite points; return `{title?, rows}` to replace the body, or `null` to hide the tooltip while keeping the cursor.
An omitted title uses `timeFormatter(time)`. Formatter errors are logged and fall back to the default tooltip.
