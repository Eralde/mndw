<script lang="ts">
import ServiceAutostartCell from './ServiceAutostartCell.svelte';
import ServiceIconActions from './ServiceIconActions.svelte';
import ServiceStateCell from './ServiceStateCell.svelte';
import type {ServiceAction} from './service-actions-renderer.svelte.js';
import type {ServiceRow} from './service-row.js';

type Props = {row: ServiceRow; onToggle: (enabled: boolean) => void; onRun: (action: ServiceAction) => void};

let {row, onToggle, onRun}: Props = $props();
</script>

<strong>{row.service.label}</strong><small>{row.service.name}</small>
{#if row.compact}<div class="compact-details">
    <ServiceStateCell {row} />
  </div>
  <div class="controls">
    <ServiceIconActions
      {row}
      {onRun}
    />
    <ServiceAutostartCell
      {row}
      {onToggle}
    />
  </div>{/if}

<style>
small { display: block; color: var(--mndw-text-subtle); }
.compact-details { margin-top: 0.25rem; }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--mndw-space-2) var(--mndw-space-3); margin-top: var(--mndw-space-2); }
</style>
