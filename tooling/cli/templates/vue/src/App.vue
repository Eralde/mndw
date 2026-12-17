<script setup lang="ts">
import {ref} from 'vue';
import type {PluginContext} from '@mndw/sdk';
import {useTranslator} from '@mndw/sdk/vue';

const {ctx} = defineProps<{ctx: PluginContext}>();
const translator = useTranslator(ctx.i18n);
// __MNDW_BACKEND_ONLY_START__
const backendMessage = ref<string | undefined>();
const backendError = ref(false);

const load = async (): Promise<void> => {
  try {
    const response = await ctx.backend.call<{message: string}>('hello', {as: 'json'});
    backendMessage.value = response.message;
    backendError.value = false;
  } catch {
    backendMessage.value = undefined;
    backendError.value = true;
  }
};
// __MNDW_BACKEND_ONLY_END__
</script>

<template>
  <section class="__MNDW_NAME__" :aria-labelledby="ctx.kind === 'page' ? 'plugin-title' : undefined">
    <h1 v-if="ctx.kind === 'page'" id="plugin-title">{{ translator.t('plugin.title') }}</h1>
    <p class="device">Device: {{ ctx.device.info.deviceName }}</p>
    <!-- __MNDW_BACKEND_ONLY_START__ -->
    <mndw-button variant="primary" type="button" @click="void load()">
      {{ translator.t('action.call-backend') }}
    </mndw-button>
    <p class="result" :role="backendError ? 'alert' : 'status'" aria-live="polite">
      <template v-if="backendError">{{ translator.t('error.backend-unavailable') }}</template>
      <template v-else-if="backendMessage !== undefined">
        {{ translator.t('status.backend-response') }}: {{ backendMessage }}
      </template>
      <template v-else>{{ translator.t('status.backend-response') }}</template>
    </p>
    <!-- __MNDW_BACKEND_ONLY_END__ -->
  </section>
</template>

<style scoped>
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
