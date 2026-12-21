<script lang="ts">
import type {Translator} from '@mndw/sdk/svelte';
import type {DetailValue} from '../details/types.js';

interface Props {
  name: string;
  translator: Translator;
  rows: readonly DetailValue[];
}

let {name, translator, rows}: Props = $props();
</script>

{#if rows.length === 0}
  <p class="details-grid__empty mndw-type-caption">{translator.t('details.empty')}</p>
{:else}
  <dl
    class="details-grid"
    aria-label={translator.t('details.label', {name})}
  >
    {#each rows as row (row.id)}
      <div
        class="details-grid__item"
        data-detail-id={row.id}
      >
        <dt class="details-grid__label mndw-type-body">{translator.t(`detail.${row.id}`)}</dt>
        <dd class="details-grid__value mndw-type-body">{row.value}</dd>
      </div>
    {/each}
  </dl>
{/if}

<style>
:global(.internet-widget) .details-grid {
  display: grid;
  grid-template-columns: minmax(min(25ch, 50%), max-content) minmax(0, 1fr);
  row-gap: var(--mndw-space-1);
  column-gap: var(--mndw-space-2);
  margin: 0;
}

:global(.internet-widget) .details-grid__item {
  display: contents;
}

:global(.internet-widget) .details-grid__label {
  min-width: 0;
  max-width: 50%;
  font-weight: var(--mndw-weight-semibold);
  overflow-wrap: anywhere;
}

:global(.internet-widget) .details-grid__value {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  text-align: left;
}

:global(.internet-widget) .details-grid__empty {
  margin: 0;
  color: var(--mndw-text-muted);
}

@container (max-width: 22.5rem) {
  :global(.internet-widget) .details-grid {
    column-gap: var(--mndw-space-1);
  }
}
</style>
