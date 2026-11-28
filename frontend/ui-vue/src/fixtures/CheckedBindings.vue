<script
  setup
  lang="ts"
>
import {ref} from 'vue';

const on = ref(false);
const enabled = ref(false);
const plain = ref(false);
const plainEnabled = ref(false);
const untyped = ref('model-value');

defineExpose({on, enabled, plain, plainEnabled, untyped});
</script>

<template>
  <mndw-checkbox
    id="typed-checkbox"
    type="checkbox"
    v-model="on"
  />
  <mndw-switch
    id="typed-switch"
    type="checkbox"
    v-model="enabled"
  />
  <mndw-checkbox
    id="plain-checkbox"
    :checked="plain"
    @change="plain = $event.currentTarget.checked"
  />
  <mndw-switch
    id="plain-switch"
    :checked="plainEnabled"
    @change="plainEnabled = $event.currentTarget.checked"
  />
  <mndw-checkbox
    id="untyped-checkbox"
    v-model="untyped"
  />
</template>
