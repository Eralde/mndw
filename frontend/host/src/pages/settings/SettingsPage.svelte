<script lang="ts">
import type {MndwTabChangeDetail} from '@mndw/ui';
import {onMount} from 'svelte';
import PageFrame from '../../layout/PageFrame.svelte';
import DiagnosticsSettings from './DiagnosticsSettings.svelte';
import GeneralSettings from './GeneralSettings.svelte';
import PluginSettings from './PluginSettings.svelte';
import MenuSettings from './menu-editor/MenuSettings.svelte';
import SelfUpdateSettings from './self-update/SelfUpdateSettings.svelte';
import {beginSettingsVisit} from './repository-check.js';
import {getHostServices} from '../../host-services-context.js';
import {HOST_PATHS} from '../../router/host-routes.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import {appState} from '../../state/app.svelte.js';
import type {PersistentSupport} from '../../services/persistent-rci-session.service.js';
import {SETTINGS_DEFAULT_TAB, SETTINGS_TAB_DEFS, settingsPath, settingsTabFromPath} from './settings-route.js';

interface CapabilityState {
  visible: boolean;
  available: boolean;
  controllerSupport: PersistentSupport | undefined;
}

let capabilityVisible = $state(false);
let capabilityAvailable = $state(false);
let controllerSupport = $state<PersistentSupport | undefined>(undefined);
const routerService = getHostServices().router;

const activeTab = $derived.by(() => {
  const pathname = routerService.current?.route.pathname
    ?? globalThis.location.pathname;

  return settingsTabFromPath(pathname) ?? SETTINGS_DEFAULT_TAB;
});

onMount(() => {
  beginSettingsVisit();

  const router = routerService.current;

  if (router?.route.pathname === HOST_PATHS.settings) {
    void router.navigate(settingsPath(SETTINGS_DEFAULT_TAB), {replace: true});
  }
});

function handleTabChange(event: CustomEvent<MndwTabChangeDetail>): void {
  const tab = SETTINGS_TAB_DEFS.find((candidate) => {
    return candidate.id === event.detail.value;
  });

  const router = routerService.current;

  if (tab === undefined || router === undefined) {
    return;
  }

  void router.navigate(settingsPath(tab.id));
}

function handleCapabilityStateChange(state: CapabilityState): void {
  capabilityVisible = state.visible;
  capabilityAvailable = state.available;
  controllerSupport = state.controllerSupport;
}
</script>

<PageFrame title={hostT('settings.title')}>
  <div
    class="mndw-settings"
    data-locale={appState.locale}
  >
    <mndw-tabs
      value={activeTab}
      onmndwtabchange={handleTabChange}
    >
      {#each SETTINGS_TAB_DEFS as tab (tab.id)}
        <mndw-tab
          id={tab.id}
          data-icon={tab.icon}
        >
          {hostT(tab.labelKey)}
        </mndw-tab>
      {/each}
      <mndw-tab-panel for="general">
        <GeneralSettings onCapabilityStateChange={handleCapabilityStateChange} />
      </mndw-tab-panel>
      <mndw-tab-panel for="diagnostics">
        <DiagnosticsSettings active={activeTab === 'diagnostics'} />
      </mndw-tab-panel>
      <mndw-tab-panel for="plugins">
        <PluginSettings
          {capabilityVisible}
          {capabilityAvailable}
          {controllerSupport}
          active={activeTab === 'plugins'}
        />
      </mndw-tab-panel>
      <mndw-tab-panel for="menu">
        <!-- Mounted only while the tab is open: it re-reads the menu when it appears and owns the undo keys. -->
        {#if activeTab === 'menu'}
          <MenuSettings />
        {/if}
      </mndw-tab-panel>
      <mndw-tab-panel for="self-update">
        <SelfUpdateSettings />
      </mndw-tab-panel>
    </mndw-tabs>
  </div>
</PageFrame>

<style>
/* The tab panel's own side padding and the content inset add up to more than a phone can spare. The dashboard reads
   the root inset, so only the panels of this page give up their side padding. */
@media (max-width: 720px) {
  .mndw-settings mndw-tab-panel {
    padding-inline: 0;
  }
}
</style>
