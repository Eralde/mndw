<script lang="ts">
import {hostT} from '../../services/host-i18n.svelte.js';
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
    {#if row.service.protected}
      <mndw-tooltip text={hostT('services.protected')}>
        <!-- A disabled control takes no focus, so the reason for the dimmed ones is a stop of its own. -->
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <span
          class="protected-label"
          tabindex="0"
        ><span aria-hidden="true">{hostT('services.protected-label')}</span><span class="mndw-visually-hidden">{
            hostT('services.protected')
          }</span></span>
      </mndw-tooltip>
    {/if}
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
.compact-details { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; margin-top: 0.25rem; }
.protected-label { color: var(--mndw-text-subtle); font: var(--mndw-type-caption); }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--mndw-space-2) var(--mndw-space-3); margin-top: var(--mndw-space-2); }
</style>
