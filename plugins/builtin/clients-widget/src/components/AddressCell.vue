<script setup lang="ts">
import type {ClientRecord} from '../services/clients.js';
import type {AddressView} from './cell-views.js';

defineOptions({inheritAttrs: false});

interface Props {
  row: ClientRecord;
  value: AddressView;
  colId: string;
}

const props = defineProps<Props>();
</script>

<template>
  <span class="address-cell">
    <span>{{ props.value.primary }}</span>
    <span class="address-cell__mac">{{ props.value.mac }}</span>
  </span>
</template>

<style scoped>
.address-cell {
  display: flex;
  flex-direction: column;
}

.address-cell__mac {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
</style>
