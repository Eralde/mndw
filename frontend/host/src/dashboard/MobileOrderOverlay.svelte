<script lang="ts">
import type {ReorderMove} from '@mndw/ui';
import {reorder} from '@mndw/ui-svelte';
import {untrack} from 'svelte';
import {hostT} from '../services/host-i18n.svelte.js';

interface OrderCard {
  id: string;
  label: string;
}

interface Props {
  cards: OrderCard[];
  onCommit: (order: string[]) => void;
  close: (result: undefined) => void;
}

let {cards, onCommit, close}: Props = $props();
let draft = $state<OrderCard[]>(
  untrack(() => cards.map((card) => ({...card}))),
);

function commit(): void {
  onCommit(draft.map((card) => card.id));
  close(undefined);
}

function move(index: number, delta: number): void {
  const targetIndex = index + delta;

  if (targetIndex < 0 || targetIndex >= draft.length) {
    return;
  }

  const next = [...draft];
  const [card] = next.splice(index, 1);

  if (card !== undefined) {
    next.splice(targetIndex, 0, card);

    draft = next;
  }
}

// One object for the list's life: the controller reads it when a move starts and ends.
const reorderOptions = {
  // `to.index` counts the cards without the moved one, which is the index `splice` takes after the card is out.
  onMove: (proposed: ReorderMove): boolean => {
    move(proposed.from.index, proposed.to.index - proposed.from.index);

    return true;
  },
};
</script>

<div class="mndw-order-overlay">
  <ul
    class="mndw-order-overlay__list"
    tabindex="-1"
    aria-label={hostT('dashboard.arrange-widgets')}
    {@attach reorder(reorderOptions)}
  >
    {#each draft as card, index (card.id)}
      <li
        class="mndw-order-card"
        data-mndw-reorder-id={card.id}
        data-mndw-reorder-label={card.label}
      >
        <mndw-button
          class="mndw-order-card__handle"
          variant="ghost"
          data-mndw-reorder-handle
          aria-label={hostT('dashboard.reorder-handle', {label: card.label})}
        >
          <mndw-icon name="menu"></mndw-icon>
        </mndw-button>
        <span class="mndw-order-card__label">{card.label}</span>
        <span
          class="mndw-order-card__moves"
          data-mndw-reorder-skip
        >
          <mndw-button
            variant="ghost"
            onclick={() => move(index, -1)}
            disabled={index === 0}
            aria-label={hostT('dashboard.move-up', {label: card.label})}
          >
            <mndw-icon name="arrow-up"></mndw-icon>
          </mndw-button>
          <mndw-button
            variant="ghost"
            onclick={() => move(index, 1)}
            disabled={index === draft.length - 1}
            aria-label={hostT('dashboard.move-down', {label: card.label})}
          >
            <mndw-icon name="arrow-down"></mndw-icon>
          </mndw-button>
        </span>
      </li>
    {/each}
  </ul>
  <div class="mndw-order-overlay__actions">
    <mndw-button
      variant="primary"
      onclick={commit}
    >{hostT('common.save')}</mndw-button>
  </div>
</div>
