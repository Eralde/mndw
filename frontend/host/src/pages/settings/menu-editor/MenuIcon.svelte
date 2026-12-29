<script lang="ts">
import {MNDW_ICON_NAMES} from '@mndw/ui';
import {getHostServices} from '../../../host-services-context.js';
import type {ResolvedIcon} from '../../../layout/menu/menu-layout.js';

interface Props {
  icon: ResolvedIcon;
}

// The one place that draws a menu icon: the group rows of the editor, the group headers of the sidebar, the picker and
// the icon library all come here. The icon is decoration, the text next to it is the name.
let {icon}: Props = $props();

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
    class="menu-icon"
    aria-hidden="true"
    style:mask-image={mask}
  ></span>
{/if}

<style>
mndw-icon {
  flex-shrink: 0;
}

/* The box of `<mndw-icon size="sm">`, so an uploaded icon sits where a curated one would. */
.menu-icon {
  display: inline-block;
  flex: none;
  width: 1rem;
  height: 1rem;
  vertical-align: -0.125em;
  background-color: currentcolor;
  mask-repeat: no-repeat;
  mask-position: center;
  mask-size: contain;
}
</style>
