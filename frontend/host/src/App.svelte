<script lang="ts">
import {onDestroy, untrack} from 'svelte';
import {Router} from 'sv-router';
import OverlayHost from './components/overlay/OverlayHost.svelte';
import ToastHost from './components/toast/ToastHost.svelte';
import DaemonUpdatedBanner from './components/DaemonUpdatedBanner.svelte';
import LiveUpdatesBanner from './components/LiveUpdatesBanner.svelte';
import LoginPage from './pages/login/LoginPage.svelte';
import {appState} from './state/app.svelte.js';
import {hostT} from './services/host-i18n.svelte.js';
import type {HostServices} from './host-services.js';
import {setHostServices} from './host-services-context.js';

const {services}: {services: HostServices} = $props();
const hostServices = untrack(() => services);

setHostServices(hostServices);

appState.theme = hostServices.theme.getTheme();
appState.locale = hostServices.locale.getLocale();
appState.localeSwitchPending = hostServices.locale.isLocaleSwitchPending();
const unsubscribeTheme = hostServices.theme.subscribeTheme((theme) => {
  appState.theme = theme;
});
const unsubscribeLocale = hostServices.locale.subscribeLocale((locale) => {
  appState.locale = locale;
});
const unsubscribeLocalePending = hostServices.locale.subscribeLocalePending(
  (pending) => {
    appState.localeSwitchPending = pending;
  },
);

onDestroy(() => {
  unsubscribeTheme();
  unsubscribeLocale();
  unsubscribeLocalePending();
});

$effect(() => {
  if (!appState.authenticated || !appState.ready) {
    return;
  }

  // Untracked: start() reads the plugin list, and a restart on every list change would end the refresh that
  // is reading it and drop the reload hint that refresh was about to show.
  untrack(() => hostServices.runtimeEvents.start());

  return () => hostServices.runtimeEvents.stop();
});
</script>

<!-- Global top-layer host stays mounted across login, loading, and navigation. -->
<OverlayHost runtime={hostServices.overlayRuntime} />
<ToastHost store={hostServices.toast} />
<DaemonUpdatedBanner />
<LiveUpdatesBanner />

{#if !appState.authenticated}
  <LoginPage />
{:else if appState.ready}
  {#key appState.pluginLoadRevision}
    <Router />
  {/key}
{:else}
  <mndw-spinner
    class="mndw-loading"
    data-locale={appState.locale}
    label={hostT('app.loading')}
  ></mndw-spinner>
{/if}
