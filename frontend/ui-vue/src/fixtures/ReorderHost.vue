<script setup lang="ts">
import type {ReorderOptions} from '@mndw/ui';
import {vMndwReorder} from '../reorder-directive.js';

defineProps<{
  label: string;
  options: ReorderOptions;
  shown: boolean;
}>();
</script>

<template>
  <ul
    v-if="shown"
    class="list"
    tabindex="-1"
    v-mndw-reorder="options"
  >
    <li
      v-for="id in ['a', 'b', 'c']"
      :key="id"
      :data-mndw-reorder-id="id"
    >
      <button data-mndw-reorder-handle>{{ id }} {{ label }}</button>
    </li>
  </ul>
</template>
