<script lang="ts">
import {onMount} from 'svelte';
import {getHostServices} from '../host-services-context.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {appState} from '../state/app.svelte.js';

const liveUpdates = getHostServices().liveUpdates;
let unavailable = $state(liveUpdates.isLiveUpdatesUnavailable());
let visible = $derived(appState.authenticated && unavailable);

onMount(() =>
  liveUpdates.subscribeLiveUpdatesUnavailable((value) => {
    unavailable = value;
  })
);
</script>

{#if visible}
  <aside
    class="mndw-live-updates-unavailable"
    role="status"
    aria-live="polite"
  >
    {hostT('app.live-updates-unavailable')}
  </aside>
{/if}

<style>
.mndw-live-updates-unavailable {
  padding: 0.75rem 1rem;
  border-bottom: 1px solid var(--mndw-warning);
  background: color-mix(in srgb, var(--mndw-warning) 14%, var(--mndw-surface));
  color: var(--mndw-text);
  font: var(--mndw-type-body);
  text-align: center;
}
</style>
