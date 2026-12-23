<script setup lang="ts">
import {inject} from 'vue';
import type {PluginI18n, ProjectedChartColor} from '@mndw/sdk';
import {useTranslator} from '@mndw/sdk/vue';

export interface LegendItem {
  readonly id: string;
  readonly label: string;
  readonly color: ProjectedChartColor;
  /** Already formatted: whole degrees, or the dash when the range has no value. */
  readonly value: string;
  readonly outdated: boolean;
}

defineProps<{items: readonly LegendItem[]}>();

const i18n = inject<PluginI18n>('mndw:plugin-i18n');

if (i18n === undefined) {
  throw new Error('TemperatureLegend requires plugin i18n to be provided');
}

const translator = useTranslator(i18n);
</script>

<template>
  <ul class="legend" role="list">
    <li v-for="item in items" :key="item.id" class="legend__item" :data-series="item.id">
      <span class="legend__swatch" :class="`legend__swatch--${item.color}`" aria-hidden="true"></span>
      <span class="legend__text">
        <span class="legend__label">{{ item.label }}</span>{{ ' ' }}<span class="legend__value">{{ item.value }}</span>
        <template v-if="item.outdated">
          {{ ' ' }}<span class="legend__outdated">{{ translator.t('legend.outdated') }}</span>
        </template>
      </span>
    </li>
  </ul>
</template>

<style scoped>
.legend {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  margin: 0.5rem 0 0;
  padding: 0;
  list-style: none;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-caption);
}

.legend__item {
  display: inline-flex;
  gap: 0.25rem;
  align-items: center;
  min-width: 0;
}

.legend__swatch {
  flex: none;
  width: 0.75rem;
  height: 0.1875rem;
  border-radius: 0.125rem;
  background: var(--mndw-accent);
}

.legend__swatch--success {
  background: var(--mndw-success);
}

.legend__swatch--warning {
  background: var(--mndw-warning);
}

.legend__value {
  color: var(--mndw-text);
  font-weight: var(--mndw-weight-semibold);
}

.legend__outdated {
  font-style: italic;
}
</style>
