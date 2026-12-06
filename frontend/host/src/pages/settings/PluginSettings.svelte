<script lang="ts">
import PluginManager from './plugin-manager/PluginManager.svelte';
import type {PersistentSupport} from '../../services/persistent-rci-session.service.js';

interface Props {
  capabilityVisible: boolean;
  capabilityAvailable: boolean;
  controllerSupport: PersistentSupport | undefined;
}

let {capabilityVisible, capabilityAvailable, controllerSupport}: Props = $props();
</script>

<section class="mndw-plugin-settings">
  <PluginManager
    {capabilityVisible}
    {capabilityAvailable}
    {controllerSupport}
  />
</section>
