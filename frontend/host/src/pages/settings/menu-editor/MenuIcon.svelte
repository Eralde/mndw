<script lang="ts">
import type {ResolvedIcon} from '../../../layout/menu/menu-layout.js';

interface Props {
  icon: ResolvedIcon;
}

// The one place that draws a menu icon: the group rows of the editor, the group headers of the sidebar and the picker
// all come here. The icon is decoration, the title next to it is the name.
let {icon}: Props = $props();
</script>

{#if icon.kind === 'curated'}
  <mndw-icon
    name={icon.name}
    size="sm"
    aria-hidden="true"
  >
  </mndw-icon>
{/if}

<style>
mndw-icon {
  flex-shrink: 0;
}
</style>
