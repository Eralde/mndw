<script lang="ts">
import type {ReorderOptions} from '@mndw/ui';
import {reorder} from '../reorder.js';

interface Props {
  onMove: ReorderOptions['onMove'];
}

let {onMove}: Props = $props();
let announce = $state<ReorderOptions['announce']>(undefined);
let scroller = $state<HTMLElement | undefined>(undefined);
let shown = $state(true);

const options: ReorderOptions = {
  get onMove() {
    return onMove;
  },
  get announce() {
    return announce;
  },
  get scroller() {
    const current = scroller;

    return () => current;
  },
};

export function setScroller(value: HTMLElement | undefined): void {
  scroller = value;
}

export function setAnnounce(value: ReorderOptions['announce']): void {
  announce = value;
}

export function setShown(value: boolean): void {
  shown = value;
}
</script>

{#if shown}
  <ul
    class="list"
    tabindex="-1"
    {@attach reorder(options)}
  >
    {#each ['a', 'b', 'c'] as id (id)}
      <li data-mndw-reorder-id={id}>
        <button data-mndw-reorder-handle>{id}</button>
      </li>
    {/each}
  </ul>
{/if}
