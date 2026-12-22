import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import {defineMndwUi} from '@mndw/ui';
import {mount as mountSvelte} from 'svelte';
import type {HostServices} from '../src/host-services.js';
import {createHostServicesContext} from '../src/host-services-context.js';
import type {MenuLayoutV1, MenuState} from '../src/layout/menu/menu-layout.js';
import {MenuStore, getMenuNavItems} from '../src/layout/menu/menu-store.svelte.js';
import MenuSettings from '../src/pages/settings/menu-editor/MenuSettings.svelte';
import type {LoadedPage, PluginRegistry} from '../src/runtime/plugin-registry.js';
import type {PageListEntry} from '../src/runtime/plugin-types.js';
import {createOverlayRuntime, createPluginOverlayService} from '../src/services/overlay/overlay-manager.svelte.js';
import {ToastStore} from '../src/services/toast/toast.svelte.js';
import '../src/styles/global.css';

interface MenuEditorFixture {
  /** The menu as the editor holds it, as `row row [group: row row]`. */
  shape: () => string;
}

declare global {
  interface Window {
    menuEditorFixture: MenuEditorFixture;
  }
}

const STORED: MenuLayoutV1 = {
  version: 1,
  items: [
    {kind: 'item', id: 'host:dashboard'},
    {kind: 'item', id: 'host:packages'},
    {
      kind: 'group',
      id: 'g-net',
      title: 'Network',
      items: [{kind: 'item', id: 'plugin:backup'}, {kind: 'item', id: 'plugin:wifi'}],
    },
    {kind: 'group', id: 'g-tools', title: 'Tools', items: []},
  ],
};

const pageOf = (name: string, label: string): LoadedPage => {
  const entry: PageListEntry = {
    name,
    version: '1.0.0',
    label,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: {routes: {}},
    type: 'page',
    route: `/${name}`,
  };

  return {entry, module: {createInstance: () => undefined}} as unknown as LoadedPage;
};

defineMndwUi();

const pages = [pageOf('backup', 'Backup'), pageOf('wifi', 'Wi-Fi system')];
const registry = {getPages: () => pages} as unknown as PluginRegistry;
const menu = new MenuStore({
  mgmtClient: {
    getMenu: () => Promise.resolve<MenuState>(STORED),
    putMenu: () => Promise.resolve(),
    deleteMenu: () => Promise.resolve(),
  },
  getAvailable: () => getMenuNavItems(registry),
});
const overlayRuntime = createOverlayRuntime();
// The menu tab reaches only these services; the rest of the host is not started on this page.
const services = {
  menu,
  registry,
  toast: new ToastStore(),
  overlayRuntime,
  hostOverlay: createPluginOverlayService('@host', '@host', overlayRuntime).service,
} as unknown as HostServices;

const shape = (): string => {
  return menu.current.items.map((entry) => {
    return entry.kind === 'group' ? `[${entry.id}: ${entry.items.map((child) => child.id).join(' ')}]` : entry.id;
  }).join(' ');
};

window.menuEditorFixture = {shape};

await menu.load();

const app = document.getElementById('app') as HTMLElement;

mountSvelte(MenuSettings, {target: app, context: createHostServicesContext(services)});

// The settings page is taller than the window, so a finger that scrolls it instead of dragging shows.
const spacer = document.createElement('div');

spacer.style.height = '1500px';
app.append(spacer);
