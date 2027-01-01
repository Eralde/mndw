<script setup lang="ts">
import type {ClientRecord} from '../services/clients.js';
import {DASH, type ConnectionView} from './cell-views.js';
import type {RssiQuality} from './rssi.js';

defineOptions({inheritAttrs: false});

interface Props {
  row: ClientRecord;
  value: ConnectionView;
  colId: string;
}

const props = defineProps<Props>();

const QUALITY_CLASS: Record<RssiQuality, string> = {
  good: 'connection-cell__rssi--good',
  fair: 'connection-cell__rssi--fair',
  weak: 'connection-cell__rssi--weak',
  unknown: '',
};
</script>

<template>
  <!-- A remembered connection: the sentence is the tooltip and the accessible name, and the icon only draws. A finger
       has no tooltip, so the client's dialog shows the same sentence. -->
  <template v-if="props.value.kind === 'none'">{{ DASH }}</template>
  <mndw-tooltip v-else-if="props.value.kind === 'remembered'" :text="props.value.text">
    <span class="connection-cell__remembered" role="img" tabindex="0" :aria-label="props.value.text">
      <mndw-icon :name="props.value.icon" size="md" aria-hidden="true"></mndw-icon>
    </span>
  </mndw-tooltip>
  <template v-else-if="props.value.kind === 'wireless'">
    {{ props.value.label }}: <span
      class="connection-cell__rssi"
      :class="QUALITY_CLASS[props.value.quality]"
      :title="props.value.title"
    >{{ props.value.rssi }}</span>; {{ props.value.rate }}
  </template>
  <template v-else>
    {{ props.value.speed }}<br>
    {{ props.value.port }}
  </template>
</template>

<style scoped>
/* The subtlest text color alone is as dark as the text beside it. Mixed 70 % with the surface it reads as dimmed and
   stays above the 3:1 an icon needs in both default themes; an opacity on the icon would not be tied to the palette. */
.connection-cell__remembered {
  display: inline-flex;
  color: color-mix(in srgb, var(--mndw-text-subtle) 70%, var(--mndw-surface));
}

.connection-cell__remembered:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: 0.125rem;
}

.connection-cell__rssi--good {
  color: var(--mndw-success);
}

.connection-cell__rssi--fair {
  color: var(--mndw-warning);
}

.connection-cell__rssi--weak {
  color: var(--mndw-danger);
}
</style>
