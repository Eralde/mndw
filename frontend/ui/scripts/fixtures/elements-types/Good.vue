<script setup lang="ts">
  import {ref} from 'vue';
  import type {MndwRowActivateDetail} from '@mndw/ui';
  import type {} from '@mndw/ui-vue';

  const busy = false;
  const count = ref(3);
  const emptyText = ref<string | null>(null);
  const onRowActivate = (event: CustomEvent<MndwRowActivateDetail>): void => {
    console.log(event.detail.key);
  };
</script>

<template>
  <div slot="actions"></div>
  <mndw-input v-model.number="count" form="settings-form"></mndw-input>
  <mndw-textarea v-model="emptyText" form="settings-form"></mndw-textarea>
  <mndw-button :variant="busy ? 'primary' : 'ghost'" disabled class="action" :aria-busy="busy ? 'true' : null">
    Save
  </mndw-button>
  <mndw-table :columns="[]" :rows="[]" row-key="id" virtual overscan="20" @mndwrowactivate="onRowActivate"></mndw-table>
</template>
