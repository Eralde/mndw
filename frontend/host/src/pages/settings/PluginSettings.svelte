<script lang="ts">
import PluginManager from './plugin-manager/PluginManager.svelte';
import type {PersistentSupport} from '../../services/persistent-rci-session.service.js';

interface Props {
  capabilityVisible: boolean;
  capabilityAvailable: boolean;
  controllerSupport: PersistentSupport | undefined;
  /** True while the "Plugins" tab is the one shown. */
  active: boolean;
}

let {capabilityVisible, capabilityAvailable, controllerSupport, active}: Props = $props();
</script>

<section class="mndw-plugin-settings">
  <PluginManager
    {capabilityVisible}
    {capabilityAvailable}
    {controllerSupport}
    {active}
  />
</section>
