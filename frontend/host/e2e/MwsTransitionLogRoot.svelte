<script lang="ts">
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import type {HostServices} from '../src/host-services.js';
import {setHostServices} from '../src/host-services-context.js';
import AppShell from '../src/layout/AppShell.svelte';
import PageFrame, {type PageFrameHeaderParts} from '../src/layout/PageFrame.svelte';

interface Props {
  services: HostServices;
  title: string;
  onHeader: (parts: PageFrameHeaderParts) => void;
  mountPage: (node: HTMLElement) => void;
}

const {services, title, onHeader, mountPage}: Props = $props();

// svelte-ignore state_referenced_locally
setHostServices(services);
</script>

<OverlayHost runtime={services.overlayRuntime} />
<AppShell>
  <PageFrame
    {title}
    {onHeader}
  >
    <div
      class="mndw-page-plugin"
      use:mountPage
    >
    </div>
  </PageFrame>
</AppShell>
