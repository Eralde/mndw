<script lang="ts">
import {hopRows} from '../model/format.js';
import type {Hop} from '../model/trace.js';

interface Props {
  hops: readonly Hop[];
  unit: string;
}

let {hops, unit}: Props = $props();
const rows = $derived(hops.flatMap((hop) => hopRows(hop)));
</script>

<div class="hops">
  {#each rows as row, index (index)}
    <div class="row">
      <span class="cell ttl">{row.ttl ?? ''}</span>
      <span class="cell address">{row.address ?? '*'}</span>
      {#each row.values as value, valueIndex (valueIndex)}
        <span class="cell value">{value}</span>
      {/each}
      {#if row.address !== null}
        <span class="cell unit">{unit}</span>
      {/if}
    </div>
  {/each}
</div>

<style>
:global(.traceroute-widget) .hops {
  display: flex;
  flex-direction: column;
  min-inline-size: 0;
  font: var(--mndw-type-body);
}

:global(.traceroute-widget) .row {
  display: flex;
  gap: var(--mndw-space-3);
  align-items: baseline;
  min-inline-size: 0;
  padding-block: 0.125rem;
}

:global(.traceroute-widget) .cell {
  font-variant-numeric: tabular-nums;
}

:global(.traceroute-widget) .ttl {
  flex: 0 0 2ch;
  color: var(--mndw-text-muted);
  text-align: end;
}

:global(.traceroute-widget) .address {
  flex: 0 1 15ch;
  overflow: hidden;
  min-inline-size: 0;
  text-overflow: ellipsis;
  white-space: nowrap;
}

:global(.traceroute-widget) .value {
  flex: 0 0 auto;
  min-inline-size: 4ch;
  text-align: end;
}

:global(.traceroute-widget) .unit {
  color: var(--mndw-text-muted);
}
</style>
