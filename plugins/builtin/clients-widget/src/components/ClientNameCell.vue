<script setup lang="ts">
  import {computed} from 'vue';
  import type {ClientRecord} from '../services/clients.js';
  import type {ClientNameView, LinkStatusView} from './cell-views.js';

  defineOptions({inheritAttrs: false});

  interface Props {
    row: ClientRecord;
    value: ClientNameView;
    colId: string;
  }

  const props = defineProps<Props>();

  const sending = computed(() => props.value.wake?.isSending() ?? false);

  function onWake(): void {
    const wake = props.value.wake;

    if (wake !== undefined && !sending.value) {
      wake.onWake();
    }
  }

  function onOpen(): void {
    props.value.open?.onOpen();
  }

  const TONE_CLASS: Record<LinkStatusView['tone'], string> = {
    up: 'clients-table__dot--up',
    down: 'clients-table__dot--down',
    unavailable: 'clients-table__dot--unavailable',
  };
</script>

<template>
  <span class="client-name-cell">
    <span
      class="clients-table__status-indicator"
      :class="TONE_CLASS[props.value.link.tone]"
      role="img"
      :title="props.value.link.label"
    >
      <span class="clients-table__sr-only">{{ props.value.link.label }}</span>
    </span>
    <span class="client-name-cell__body">
      <button
        v-if="props.value.open"
        type="button"
        class="client-name client-name--button"
        :title="props.value.displayName"
        :aria-label="props.value.open.ariaLabel"
        :data-client-settings="props.row.mac"
        @click="onOpen"
      >{{ props.value.displayName }}</button>
      <span v-else class="client-name" :title="props.value.displayName">{{ props.value.displayName }}</span>
      <!-- aria-disabled, not disabled: a disabled button drops keyboard focus while the request runs. The label
           stays the same while sending, so the button keeps its size and the cell does not jump. -->
      <mndw-button
        v-if="props.value.wake"
        class="client-name-cell__wake"
        variant="secondary"
        size="sm"
        data-no-activate
        :aria-label="props.value.wake.ariaLabel"
        :aria-disabled="sending ? 'true' : undefined"
        :aria-busy="sending ? 'true' : undefined"
        @click="onWake"
      >
        {{ props.value.wake.label }}
      </mndw-button>
    </span>
  </span>
</template>

<style scoped>
.client-name-cell {
  display: flex;
  align-items: flex-start;
  gap: var(--mndw-space-2);
}

.client-name-cell__body {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--mndw-space-1);
  min-width: 0;
}

/* One line with an ellipsis at the edge of the cell: a long name must not push the row taller or the button out of
   place. The full name is in the title attribute. The name stretches to the body's width (the body shrinks to the
   cell) instead of sizing to its text: an unwrapped line's fit-content width is its whole text, so the name would
   run past the cell and over the next column. */
.client-name {
  align-self: stretch;
  min-width: 0;
  font-weight: var(--mndw-weight-semibold);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.client-name--button {
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-weight: var(--mndw-weight-semibold);
  text-align: start;
  cursor: pointer;
}

.client-name--button:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: 0.125rem;
}

.client-name-cell__wake[aria-busy='true'] {
  opacity: 0.6;
  cursor: progress;
}

.clients-table__status-indicator {
  display: inline-block;
  flex: none;
  /* Centers the dot on the first line, where the name is. */
  margin-block-start: calc((1lh - 0.625rem) / 2);
  width: 0.625rem;
  height: 0.625rem;
  border-radius: 50%;
}

.clients-table__dot--up {
  background: var(--mndw-success);
}

.clients-table__dot--down {
  background: var(--mndw-border);
}

.clients-table__dot--unavailable {
  background: var(--mndw-text-subtle);
}

.clients-table__sr-only {
  position: absolute;
  inline-size: 0;
  block-size: 0;
  overflow: hidden;
  margin: 0;
  padding: 0;
  border: 0;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
}
</style>
