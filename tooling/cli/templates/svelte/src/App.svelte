<script lang="ts">
import type {PluginContext} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';

let {ctx}: {ctx: PluginContext} = $props();
const translator = $derived(createTranslator(ctx.i18n));
// __MNDW_BACKEND_ONLY_START__
let backendMessage = $state<string | undefined>();
let backendError = $state(false);

const load = async (): Promise<void> => {
  try {
    const response = await ctx.backend.call<{message: string}>('hello', {
      as: 'json',
    });
    backendMessage = response.message;
    backendError = false;
  } catch {
    backendMessage = undefined;
    backendError = true;
  }
};
// __MNDW_BACKEND_ONLY_END__
</script>

<section
  class="__MNDW_NAME__"
  aria-labelledby={ctx.kind === 'page' ? 'plugin-title' : undefined}
>
  {#if ctx.kind === 'page'}
    <h1 id="plugin-title">{$translator.t('plugin.title')}</h1>
  {/if}
  <p class="device">Device: {ctx.device.info.deviceName}</p>
  <!-- __MNDW_BACKEND_ONLY_START__ -->
  <mndw-button
    variant="primary"
    type="button"
    onclick={() => void load()}
  >
    {$translator.t('action.call-backend')}
  </mndw-button>
  <p
    class="result"
    role={backendError ? 'alert' : 'status'}
    aria-live="polite"
  >
    {#if backendError}
      {$translator.t('error.backend-unavailable')}
    {:else if backendMessage !== undefined}
      {$translator.t('status.backend-response')}: {backendMessage}
    {:else}
      {$translator.t('status.backend-response')}
    {/if}
  </p>
  <!-- __MNDW_BACKEND_ONLY_END__ -->
</section>

<style>
.__MNDW_NAME__ {
  padding: var(--mndw-space-4);
  font-family: var(--mndw-font-sans);
  color: var(--mndw-text);
  background: var(--mndw-surface);
}

.__MNDW_NAME__ .device {
  margin: 0 0 var(--mndw-space-3);
  color: var(--mndw-text-muted);
}
/* __MNDW_BACKEND_ONLY_START__ */

.__MNDW_NAME__ .result {
  margin-block: var(--mndw-space-3) 0;
}
/* __MNDW_BACKEND_ONLY_END__ */
</style>
