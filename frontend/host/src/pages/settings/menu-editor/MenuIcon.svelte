<script lang="ts">
import type {ResolvedIcon} from '../../../layout/menu/menu-layout.js';

interface Props {
  icon: ResolvedIcon;
}

// Draws nothing yet. The group rows of the editor and the group headers of the sidebar already place it, so drawing
// icons later changes this file only.
let {icon}: Props = $props();

// svelte-ignore state_referenced_locally
void icon;
</script>
