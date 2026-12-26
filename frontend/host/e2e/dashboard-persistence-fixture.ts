import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import '../src/styles/global.css';
import {defineMndwUi} from '@mndw/ui';
import type {MndwPlugin} from '@mndw/sdk';
import {mount} from 'svelte';
import {createHostServices} from '../src/host-services.js';
import {createHostServicesContext} from '../src/host-services-context.js';
import {
  applyPluginListSnapshot,
  setPluginLoadListOutcome,
  setPluginLoadState,
} from '../src/runtime/plugin-load-state.svelte.js';
import {PluginRegistry} from '../src/runtime/plugin-registry.js';
import type {WidgetListEntry} from '../src/runtime/plugin-types.js';
import {appState} from '../src/state/app.svelte.js';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import DashboardPage from '../src/dashboard/DashboardPage.svelte';

const widgetName = 'dashboard-persistence-fixture';
const widgetEntry: WidgetListEntry = {
  name: widgetName,
  version: '1.0.0',
  label: 'Persistence fixture',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
  type: 'widget',
  size: {w: 4, h: 3},
};
const widgetModule: MndwPlugin = {
  createInstance: (container) => {
    const content = document.createElement('p');

    content.textContent = 'Dashboard persistence fixture widget';

    container.append(content);

    return {unmount: (): void => content.remove()};
  },
};
const services = createHostServices();
const registry = new PluginRegistry({catalog: services.catalog});

registry.register({entry: widgetEntry, module: widgetModule});
setPluginLoadListOutcome('ok');
applyPluginListSnapshot([widgetEntry]);
setPluginLoadState(widgetName, 'loaded');

appState.locale = 'en';
appState.pluginLoadError = null;

defineMndwUi();

const app = document.querySelector<HTMLElement>('#app');
const overlay = document.querySelector<HTMLElement>('#overlay');

if (app === null || overlay === null) {
  throw new Error('Dashboard persistence fixture root is missing');
}

mount(OverlayHost, {target: overlay, props: {runtime: services.overlayRuntime}});
mount(
  DashboardPage,
  {
    target: app,
    context: createHostServicesContext({...services, registry}),
  },
);
