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
</div>

<style>
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--mndw-space-3); }
.actions mndw-button { margin: 0; }
</style>
