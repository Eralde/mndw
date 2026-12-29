<script setup lang="ts">
  import type {} from '@mndw/ui-vue';

  const onChange = (event: Event): void => {
    console.log(event);
  };
</script>

<template>
  <mndw-button variant="primarry">Save</mndw-button>
  <mndw-button varient="primary">Save</mndw-button>
  <mndw-tabs @mndwtabchnage="onChange"></mndw-tabs>
  <mndw-switch checked="yes" @change="onChange"></mndw-switch>
</template>
