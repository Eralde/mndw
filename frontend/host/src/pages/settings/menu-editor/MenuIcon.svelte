<script lang="ts">
import {MNDW_ICON_NAMES} from '@mndw/ui';
import {getHostServices} from '../../../host-services-context.js';
import type {ResolvedIcon} from '../../../layout/menu/menu-layout.js';

interface Props {
  icon: ResolvedIcon;
  /** Keep the place of the icon when there is nothing to draw (no icon, or an upload that has not arrived yet). */
  reserve?: boolean;
}

// The one place that draws a menu icon: the group rows of the editor, the group headers of the sidebar, the picker and
// the icon library all come here. The icon is decoration, the text next to it is the name. The rows that stand in a
// column with other rows ask to `reserve` the place, so a title does not stand left of its neighbors.
let {icon, reserve = false}: Props = $props();

const menu = getHostServices().menu;

// An uploaded icon is a mask over the text color: the SVG stays an image and never enters the document.
const mask = $derived(icon.kind === 'upload' ? menu.iconMask(icon.id) : undefined);
</script>

{#if icon.kind === 'curated'}
  <mndw-icon
    name={MNDW_ICON_NAMES.find((name) => name === icon.name)}
    size="sm"
    aria-hidden="true"
  >
  </mndw-icon>
{:else if mask !== undefined}
  <span
    class="menu-icon menu-icon--mask"
    aria-hidden="true"
    style:mask-image={mask}
  ></span>
{:else if reserve}
  <span
    class="menu-icon"
    aria-hidden="true"
  ></span>
{/if}

<style>
mndw-icon {
  flex-shrink: 0;
  width: var(--mndw-item-icon-size, 1rem);
  height: var(--mndw-item-icon-size, 1rem);
}

/* The box of the curated icon, so an uploaded icon sits where a curated one would, and an empty one holds the place.
   The side menu of a phone sets a larger size for all three; everywhere else it is 1rem, the box of `size="sm"`. */
.menu-icon {
  display: inline-block;
  flex: none;
  width: var(--mndw-item-icon-size, 1rem);
  height: var(--mndw-item-icon-size, 1rem);
  vertical-align: -0.125em;
}

.menu-icon--mask {
  background-color: currentcolor;
  mask-repeat: no-repeat;
  mask-position: center;
  mask-size: contain;
}
</style>
