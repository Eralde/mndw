<script setup lang="ts">
import {computed, ref} from 'vue';
import type {Translator} from '@mndw/sdk';
import type {MndwSwitch} from '@mndw/ui';
import {SERIES, type SeriesId, shownSeries, toggleSeries} from '../series.js';

interface Props {
  /** Series the device reports; only these are offered. */
  supported: readonly SeriesId[];
  hidden: readonly SeriesId[];
  onHiddenChange: (hidden: SeriesId[]) => void;
  translator: Translator;
}

const props = defineProps<Props>();
const hidden = ref<SeriesId[]>([...props.hidden]);

const offered = computed(() => {
  return SERIES.filter((definition) => props.supported.includes(definition.id));
});
const shownIds = computed(() => shownSeries(offered.value, hidden.value).map((definition) => definition.id));

function onToggle(id: SeriesId, event: Event): void {
  hidden.value = toggleSeries(offered.value, hidden.value, id, (event.currentTarget as MndwSwitch).checked);
  props.onHiddenChange(hidden.value);
}
</script>

<template>
  <div class="temperature-settings">
    <fieldset class="temperature-settings__group">
      <legend>{{ props.translator.t('settings.series') }}</legend>
      <mndw-switch
        v-for="definition in offered"
        :key="definition.id"
        class="temperature-settings__row"
        :checked="shownIds.includes(definition.id)"
        :disabled="shownIds.length === 1 && shownIds[0] === definition.id"
        @change="onToggle(definition.id, $event)"
      >
        {{ props.translator.t(definition.labelKey) }}
      </mndw-switch>
    </fieldset>
  </div>
</template>

<style scoped>
.temperature-settings {
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.temperature-settings__group {
  display: grid;
  gap: var(--mndw-space-2);
  margin: 0;
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  padding: var(--mndw-space-3);
}

.temperature-settings__row {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
  min-height: var(--mndw-target-min);
}
</style>
