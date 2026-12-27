<script lang="ts">
import {scrollbar} from '@mndw/ui-svelte';
import {parseWidgetTileId} from './grid-layout-persistence.js';
import {ensureTileController} from './tile-controller.js';
import {getHostServices} from '../host-services-context.js';

interface Props {
  order: string[];
  onRemoveRequest: (tileId: string) => void;
}

let {order, onRemoveRequest}: Props = $props();
const services = getHostServices();
const registry = services.registry;
const pluginContextServices = {
  locale: services.locale,
  palette: services.palette,
  telemetry: services.telemetry,
  telemetryGathering: services.telemetryGathering,
  eventStream: services.eventStream,
  rci: services.rci,
  interfaces: services.interfaces,
  policies: services.policies,
  clients: services.clients,
  mws: services.mws,
  sessionExpiry: services.sessionExpiry,
  theme: services.theme,
  tickerPool: services.tickerPool,
  overlayRuntime: services.overlayRuntime,
  toast: services.toast,
  sharedStorage: services.sharedStorage,
  navigation: services.router.navigation,
};

/**
 * Svelte action: adopts the shared tile controller's frame into this flow shell.
 * The controller attaches the frame before it mounts a new plugin, so the plugin measures a connected container.
 * appendChild reparents the live DOM node from wherever it was (a destroyed desktop
 * grid item, a previous mobile mount) without remounting the plugin. No detach on
 * destroy — the controller keeps owning the frame; the next shell adopts it.
 */
function adoptTile(node: HTMLElement, tileId: string): void {
  const parsed = parseWidgetTileId(tileId);

  if (parsed === null) {
    node.remove();

    return;
  }

  const controller = ensureTileController(
    pluginContextServices,
    registry,
    parsed.pluginName,
    `${parsed.pluginName}:${parsed.counter}`,
    onRemoveRequest,
    services.pluginStylesheets,
    {layout: 'mobile', attach: (frame) => node.appendChild(frame)},
  );

  if (controller === null) {
    node.remove();
  }
}
</script>

<!-- The outer element scrolls and draws the bar; the flex column lives on the plain child. -->
<div
  class="mndw-mobile-dashboard-scroll"
  {@attach scrollbar()}
>
  <div class="mndw-mobile-dashboard">
    {#each order as tileId (tileId)}
      <div
        class="mndw-mobile-tile"
        use:adoptTile={tileId}
      >
      </div>
    {/each}
  </div>
</div>
