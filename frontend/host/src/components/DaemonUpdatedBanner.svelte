<script lang="ts">
import {onMount} from 'svelte';
import {getHostServices} from '../host-services-context.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {appState} from '../state/app.svelte.js';

const runtimeEvents = getHostServices().runtimeEvents;
let hasVersionMismatch = $state(runtimeEvents.hasDaemonVersionMismatch());
let visible = $derived(appState.authenticated && hasVersionMismatch);

onMount(() =>
  runtimeEvents.subscribe((hasMismatch) => {
    hasVersionMismatch = hasMismatch;
  })
);
</script>

{#if visible}
  <aside
    class="mndw-daemon-updated"
    role="status"
    aria-live="polite"
  >
    {hostT('app.daemon-updated')}
  </aside>
{/if}

<style>
.mndw-daemon-updated {
  padding: 0.75rem 1rem;
  border-bottom: 1px solid var(--mndw-warning);
  background: color-mix(in srgb, var(--mndw-warning) 14%, var(--mndw-surface));
  color: var(--mndw-text);
  font: var(--mndw-type-body);
  text-align: center;
}
</style>
