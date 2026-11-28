<script
  setup
  lang="ts"
>
import {ref} from 'vue';

const text = ref('start');
const lazyText = ref('start');
const choice = ref('first');
const segment = ref('day');
const radio = ref('day');
const level = ref(3);

defineExpose({text, lazyText, choice, segment, radio, level});
</script>

<template>
  <mndw-input
    id="text"
    v-model="text"
  />
  <mndw-input
    id="lazy-text"
    v-model.lazy="lazyText"
  />
  <mndw-select
    id="choice"
    v-model="choice"
  >
    <mndw-option value="first">First</mndw-option>
    <mndw-option value="second">Second</mndw-option>
  </mndw-select>
  <mndw-segmented
    id="segment"
    v-model="segment"
  >
    <mndw-segment value="day">Day</mndw-segment>
    <mndw-segment value="week">Week</mndw-segment>
  </mndw-segmented>
  <mndw-radio-group
    id="radio"
    v-model="radio"
  >
    <mndw-radio value="day">Day</mndw-radio>
    <mndw-radio value="week">Week</mndw-radio>
  </mndw-radio-group>
  <mndw-slider
    id="level"
    v-model.number="level"
    min="0"
    max="10"
    step="1"
  />
</template>
