<script lang="ts">
import type {Translator} from '@mndw/sdk/svelte';
import {getSpeedUpperLimit} from '@mndw/ui';
import type {ClockSample, InterfaceTraffic, TrafficProblem} from '../rci/traffic.js';
import {toTxRxChartData} from '../utils/chart-data.utils.js';

interface Props {
  name: string;
  translator: Translator;
  traffic: InterfaceTraffic | null;
  clock: ClockSample | null;
  /** The last read of this connection failed: a caption takes the place of the chart. */
  problem: TrafficProblem | null;
}

let {name, translator, traffic, clock, problem}: Props = $props();

const chartData = $derived(
  toTxRxChartData(
    traffic?.tx ?? [],
    traffic?.rx ?? [],
    clock?.deviceTime ?? null,
    clock?.rrdTimestamp ?? null,
  ),
);
// A new function per translator snapshot: the chart redraws its axis and tooltip only when the reference changes.
const valueFormatter = $derived.by(() => {
  const {formatSpeed} = translator;

  return (value: number): string => formatSpeed(value);
});
const valueDomain = $derived.by(() => {
  const values = chartData.series.flatMap((series) => series.data.map((point) => point.value));

  return {min: 0, max: getSpeedUpperLimit(Math.max(...values, 0))};
});
</script>

{#if problem !== null}
  <mndw-status-notice
    class="connection-chart__problem"
    tone="warning"
  >
    {translator.t('chart.problem')}
  </mndw-status-notice>
{:else}
  <mndw-line-chart
    class="connection-chart"
    frame
    series={chartData.series}
    domain={chartData.domain}
    {valueFormatter}
    {valueDomain}
    empty-label={translator.t('chart.empty')}
    aria-label={translator.t('chart.label', {name})}
  ></mndw-line-chart>
{/if}

<style>
:global(.internet-widget) .connection-chart {
  display: block;
  width: 100%;
  height: 10rem;
}

:global(.internet-widget) .connection-chart__problem {
  display: block;
}

@container mndw-tile (max-width: 22.5rem) {
  :global(.internet-widget) .connection-chart {
    height: 7.5rem;
  }
}
</style>
