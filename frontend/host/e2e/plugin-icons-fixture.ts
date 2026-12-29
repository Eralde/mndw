import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import {mount as mountSvelte} from 'svelte';
import FloatingAddPanel from '../src/dashboard/FloatingAddPanel.svelte';
import {createHostServices} from '../src/host-services.js';
import {createHostServicesContext} from '../src/host-services-context.js';
import Sidebar from '../src/layout/Sidebar.svelte';
import type {MenuLayoutV1, MenuState} from '../src/layout/menu/menu-layout.js';
import {MenuStore, getMenuNavItems} from '../src/layout/menu/menu-store.svelte.js';
import MenuSettings from '../src/pages/settings/menu-editor/MenuSettings.svelte';
import type {LoadedPage, LoadedWidget, PluginRegistry} from '../src/runtime/plugin-registry.js';
import {applyPluginListSnapshot} from '../src/runtime/plugin-load-state.svelte.js';
import type {PageListEntry, WidgetListEntry} from '../src/runtime/plugin-types.js';
import {appState} from '../src/state/app.svelte.js';
import '../src/styles/global.css';

interface IconFixture {
  signIn: () => void;
  openDrawer: () => void;
}

// `view` picks the screen, `lang` the language, `theme` the theme, `drawer` opens the side menu of a phone, `long=1`
// gives one plugin a name that is one long word.
const query = new URLSearchParams(location.search);
const view = query.get('view') ?? 'sidebar';
const STORED: MenuLayoutV1 = {
  version: 1,
  items: [
    {
      kind: 'item',
      id: 'host:dashboard',
    },
    {
      kind: 'item',
      id: 'host:packages',
    },
    {
      kind: 'item',
      id: 'plugin:alpha',
    },
    {
      kind: 'group',
      id: 'g-tools',
      title: 'Tools',
      items: [{kind: 'item', id: 'plugin:beta'}, {kind: 'item', id: 'plugin:gamma'}],
    },
    {
      kind: 'item',
      id: 'plugin:delta',
    },
    {
      kind: 'item',
      id: 'plugin:epsilon',
    },
  ],
};
// Three made-up icons, one plugin without an icon (delta) and one whose file is broken (epsilon).
const ICON_PATH = 'assets/icon.svg';
const NAMES = {alpha: 'Traffic map', beta: 'Wi-Fi guests',
  gamma: query.get('long') === '1' ? 'Extraordinarilylongpluginnamewithoutanyspaces' : 'Backup', delta: 'No icon',
  epsilon: 'Broken icon'};
const WITHOUT_ICON = new Set(['delta']);

const baseEntry = (name: keyof typeof NAMES): Omit<PageListEntry, 'type' | 'route'> => ({
  name,
  version: '1.0.0',
  label: NAMES[name],
  description: `What ${NAMES[name]} does for the people who use it.`,
  entry: 'index.js',
  ...(WITHOUT_ICON.has(name) ? {} : {icon: ICON_PATH}),
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
});
const names = Object.keys(NAMES) as (keyof typeof NAMES)[];
const pageEntries: PageListEntry[] = names.map((name) => ({...baseEntry(name), type: 'page', route: `/${name}`}));
const widgetEntries: WidgetListEntry[] = names.map((name) => ({...baseEntry(name), type: 'widget',
  size: {w: 4, h: 3}})
);
const pages = pageEntries.map((entry) => ({entry, module: {createInstance: () => undefined}}) as unknown as LoadedPage);
const widgets = widgetEntries.map((entry) =>
  ({entry, module: {createInstance: () => undefined}}) as unknown as LoadedWidget
);
const registry = {getPages: () => pages, getWidgets: () => widgets} as unknown as PluginRegistry;

defineMndwUi({iconSpriteUrl});

document.documentElement.dataset.theme = query.get('theme') ?? 'light';

const lang = query.get('lang') ?? 'en';
const services = createHostServices({
  setUiLocale: (locale): void => {
    appState.locale = locale;
  },
});
const menu = new MenuStore({
  mgmtClient: {
    getMenu: () => Promise.resolve<MenuState>(STORED),
    putMenu: () => Promise.resolve(),
    deleteMenu: () => Promise.resolve(),
    getMenuIcons: () => Promise.resolve([]),
    uploadMenuIcon: () => Promise.reject(new Error('This page does not upload.')),
    deleteMenuIcon: () => Promise.resolve(),
  },
  getAvailable: () => getMenuNavItems(registry),
});
const context = createHostServicesContext({...services, menu, registry} as typeof services);

await services.locale.setLocale(lang);

appState.locale = lang;
appState.theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';

applyPluginListSnapshot(pageEntries);

await menu.load();

// The sign-in happens last, as in the host: nothing asks for an icon before this line.
const signIn = (): void => {
  appState.authenticated = true;
};

(window as unknown as {iconFixture: IconFixture}).iconFixture = {
  signIn,
  openDrawer: (): void => {
    appState.mobileSidebarOpen = true;
  },
};

// `at` stands for the page the sidebar marks as current: the fixture has no router, so it reads the address bar.
const at = query.get('at');

if (at !== null) {
  history.replaceState(null, '', at);
}

const app = document.getElementById('app') as HTMLElement;

if (query.get('drawer') === '1') {
  appState.mobileSidebarOpen = true;
}

if (view === 'sidebar') {
  app.style.padding = '0';
  app.innerHTML =
    '<div class="mndw-app-shell"><div class="mndw-app-shell__body"><main class="mndw-app-shell__content"></main></div></div>';

  const body = app.querySelector('.mndw-app-shell__body') as HTMLElement;

  mountSvelte(Sidebar, {target: body, anchor: body.firstChild as Node, context});
} else if (view === 'dialog') {
  const frame = document.createElement('div');

  frame.style.cssText = 'display:grid;place-items:center;min-height:100%';

  app.append(frame);
  mountSvelte(
    FloatingAddPanel,
    {target: frame, props: {onAddWidget: () => undefined, close: () => undefined}, context},
  );
} else {
  mountSvelte(MenuSettings, {target: app, context});
}

if (query.get('signin') !== 'later') {
  signIn();
}
