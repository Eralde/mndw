<script lang="ts">
import {hostT} from '../../services/host-i18n.svelte.js';
import type {ServiceRow} from './service-row.js';
import type {ServiceAction} from './service-actions-renderer.svelte.js';

type Props = {row: ServiceRow; onRun: (action: ServiceAction) => void};

let {row, onRun}: Props = $props();

// All three always stand in this order, so a button never moves under a finger: the state only dims what cannot be done.
const actions = [
  {action: 'start', label: 'services.start', icon: 'play', guardProtected: false},
  {action: 'stop', label: 'services.stop', icon: 'square', guardProtected: true},
  {action: 'restart', label: 'services.restart', icon: 'rotate-cw', guardProtected: true},
] as const;

const stateKnown = $derived.by(() => !row.rowError && row.service.state !== 'unknown');

const unavailable = (action: ServiceAction, guardProtected: boolean): boolean => {
  if (row.busy || (guardProtected && row.service.protected)) {
    return true;
  }

  if (!stateKnown) {
    return false;
  }

  return action === 'start' ? row.service.state === 'running' : row.service.state === 'stopped';
};
</script>

<div class="actions">
  {#each actions as {action, label, icon, guardProtected} (action)}
    <mndw-tooltip text={hostT(label)}>
      <mndw-button
        variant="secondary"
        aria-label={hostT(label)}
        disabled={unavailable(action, guardProtected)}
        onclick={() => onRun(action)}
      >
        <mndw-icon name={icon}></mndw-icon>
      </mndw-button>
    </mndw-tooltip>
  {/each}
  {#if row.service.protected}
    <mndw-tooltip text={hostT('services.protected')}>
      <!-- A disabled button takes no focus, so the reason for the two dimmed ones is a stop of its own. -->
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

<style>
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--mndw-space-2); margin-top: var(--mndw-space-2); }
.actions mndw-button { margin: 0; }
.protected-label { padding: 0 0.25rem; color: var(--mndw-text-subtle); font: var(--mndw-type-caption); }
</style>
