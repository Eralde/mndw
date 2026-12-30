<script lang="ts">
import {onDestroy} from 'svelte';
import {getHostServices} from '../../host-services-context.js';
import {downloadDiagnostics} from '../../services/diagnostics.service.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import {appState} from '../../state/app.svelte.js';
import BackendStatus from './plugin-manager/BackendStatus.svelte';

interface Props {
  /** True while the tab "Diagnostics" is the one shown: the status of the plugin backends is read only then. */
  active: boolean;
}

let {active}: Props = $props();

const DIAGNOSTICS_DOWNLOAD_TOAST_KEY = 'settings.diagnostics.download';
const services = getHostServices();
const toast = services.toast;

let diagnosticsLoading = $state(false);
let destroyed = false;

onDestroy(() => {
  destroyed = true;
});

async function downloadHostDiagnostics(): Promise<void> {
  diagnosticsLoading = true;

  try {
    await downloadDiagnostics(undefined, {sessionGuard: services.sessionExpiry.guard});
    if (destroyed) {
      return;
    }
    toast.dismissKey(DIAGNOSTICS_DOWNLOAD_TOAST_KEY);
  } catch {
    if (destroyed) {
      return;
    }
    toast.error(
      hostT('settings.diagnostics-failed'),
      {
        key: DIAGNOSTICS_DOWNLOAD_TOAST_KEY,
      },
    );
  } finally {
    if (!destroyed) {
      diagnosticsLoading = false;
    }
  }
}
</script>

<section
  class="mndw-diagnostics-settings"
  data-locale={appState.locale}
  aria-label={hostT('settings.diagnostics-tab')}
>
  <h2>{hostT('settings.diagnostics-tab')}</h2>
  <p>{hostT('settings.diagnostics-description')}</p>
  <mndw-button
    variant="secondary"
    disabled={diagnosticsLoading}
    onclick={() => void downloadHostDiagnostics()}
  >
    {
      diagnosticsLoading
      ? hostT('settings.downloading')
      : hostT('settings.download-diagnostics')
    }
  </mndw-button>

  <!-- Mounted only while the tab is shown: it asks the daemon for the limits and the plugins when it appears. -->
  {#if active}
    <BackendStatus client={services.mgmtClient} />
  {/if}
</section>

<style>
.mndw-diagnostics-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
}

.mndw-diagnostics-settings h2,
.mndw-diagnostics-settings p {
  margin: 0;
}
</style>
