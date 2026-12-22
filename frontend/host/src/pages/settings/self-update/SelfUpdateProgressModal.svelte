<script lang="ts">
import {hostT} from '../../../services/host-i18n.svelte.js';
import type {SelfUpdateProgress} from './self-update.types.js';

interface Props {
  progress: SelfUpdateProgress;
  close: (result: 'close') => void;
}

let {progress, close}: Props = $props();

const message = $derived.by((): string => {
  if (progress.phase === 'preparing') {
    return hostT('settings.self-update-preparing');
  }

  if (progress.phase === 'unconfirmed') {
    return hostT('settings.self-update-unconfirmed-modal');
  }

  return progress.operation === 'revert'
    ? hostT('settings.self-update-reverting', {version: progress.targetVersion})
    : hostT('settings.self-update-updating', {version: progress.targetVersion});
});
</script>

<div class="mndw-self-update-progress-modal">
  {#if progress.phase === 'unconfirmed'}
    <p role="status">{message}</p>
    <mndw-button
      variant="secondary"
      onclick={() => close('close')}
    >
      {hostT('common.close')}
    </mndw-button>
  {:else}
    <mndw-spinner label={message}></mndw-spinner>
  {/if}
</div>

<style>
.mndw-self-update-progress-modal {
  display: grid;
  min-width: min(420px, calc(100vw - var(--mndw-space-6)));
  gap: var(--mndw-space-4);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

mndw-button {
  justify-self: end;
}
</style>
