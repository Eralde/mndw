<script lang="ts">
import {HOST_ITEM_ICONS} from '../../layout/menu/menu-icons.js';
import {type PluginIconSource, pluginIconUrl, pluginIcons} from '../../runtime/plugin-icons.js';
import {appState} from '../../state/app.svelte.js';

interface Props {
  /** The menu id of the row (`host:dashboard`, `plugin:<name>`): a host page has its own glyph. */
  id: string;
  /** The plugin behind the row, for its icon file. */
  source?: PluginIconSource | undefined;
  /** False while the row is out of sight (a closed drawer): the file is not asked for until it is true. */
  active?: boolean;
}

// An icon is decoration: the text next to it is the name of the row, so nothing here is read out. The box has its size
// from the first paint, so the text does not move when the file arrives. A plugin without an icon, or whose file is
// missing or refused, keeps the empty box: the names of all rows stand at one place.
let {id, source, active = true}: Props = $props();

const hostGlyph = $derived(HOST_ITEM_ICONS[id]);
const url = $derived(hostGlyph !== undefined || source === undefined ? undefined : pluginIconUrl(source));
const state = $derived(url === undefined ? undefined : pluginIcons.state(url));

$effect(() => {
  if (active && appState.authenticated && url !== undefined && source !== undefined) {
    pluginIcons.request(source.name, url);
  }
});

const mask = $derived(state?.status === 'ready' ? state.mask : undefined);
</script>

<span
  class="item-icon"
  class:item-icon--mask={mask !== undefined}
  aria-hidden="true"
  style:mask-image={mask}
>
  {#if hostGlyph !== undefined}
    <mndw-icon
      name={hostGlyph}
      size="sm"
    >
    </mndw-icon>
  {/if}
</span>

<style>
.item-icon {
  display: inline-flex;
  flex: none;
  justify-content: center;
  align-items: center;
  width: var(--mndw-item-icon-size, 1rem);
  height: var(--mndw-item-icon-size, 1rem);
}

.item-icon mndw-icon {
  width: 100%;
  height: 100%;
}

/* The file is a mask over the text color: only its shape counts, and it stays an image that never enters the document. */
.item-icon--mask {
  mask-position: center;
  mask-size: contain;
  mask-repeat: no-repeat;
  background-color: currentcolor;
}

/* In forced colors a background is replaced by the canvas color, which would hide the shape, and the opt-out keeps the
   author's text color, an accent for a current page, instead of the one the system chose for the text. So the shape takes
   the system color of the text beside it: link text in the sidebar, button text in the dialog, plain text elsewhere. */
@media (forced-colors: active) {
  .item-icon--mask {
    forced-color-adjust: none;
    background-color: CanvasText;
  }

  :global(a) .item-icon--mask {
    background-color: LinkText;
  }

  :global(mndw-button) .item-icon--mask {
    background-color: ButtonText;
  }
}
</style>
