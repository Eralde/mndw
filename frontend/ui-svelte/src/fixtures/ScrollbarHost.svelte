<script lang="ts">
import type {ScrollbarOverscroll} from '@mndw/ui';
import {scrollbar} from '../scrollbar.js';

interface Props {
  overscroll?: ScrollbarOverscroll;
}

let {overscroll = 'auto'}: Props = $props();

let shown = $state(true);
let label = $state('first');

export function setOverscroll(value: ScrollbarOverscroll): void {
  overscroll = value;
}

export function setShown(value: boolean): void {
  shown = value;
}

export function setLabel(value: string): void {
  label = value;
}
</script>

{#if shown}
  <div
    class="scroller"
    {@attach scrollbar({overscroll})}
  >
    {label}
  </div>
{/if}
