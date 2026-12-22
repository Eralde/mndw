import {flushSync, mount} from 'svelte';
import {vi} from 'vitest';
import {createHostServicesContext} from '../../../host-services-context.js';
import type {MenuState} from '../../../layout/menu/menu-layout.js';
import {MenuStore, getMenuNavItems} from '../../../layout/menu/menu-store.svelte.js';
import type {LoadedPage, PluginRegistry} from '../../../runtime/plugin-registry.js';
import type {PageListEntry} from '../../../runtime/plugin-types.js';
import MenuSettings from './MenuSettings.svelte';
import {ToastStore} from '../../../services/toast/toast.svelte.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';

export interface MenuKitOptions {
  /** What the device holds; `null` is "nothing stored". */
  stored?: MenuState;
  /** Page plugins as `[name, label]`. */
  pages?: ReadonlyArray<readonly [string, string]>;
}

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

  return {entry, module: {createInstance: vi.fn()}};
};

/** A menu store over a fake device, and the host services around it, for mounting the editor components. */
export const createMenuKit = (options: MenuKitOptions = {}) => {
  const {services} = createTestLocaleController();
  const pages = (options.pages ?? []).map(([name, label]) => pageOf(name, label));
  const registry = {getPages: () => pages} as unknown as PluginRegistry;
  const toast = new ToastStore();
  const mgmtClient = {
    getMenu: vi.fn<() => Promise<MenuState>>().mockResolvedValue(options.stored ?? null),
    putMenu: vi.fn().mockResolvedValue(undefined),
    deleteMenu: vi.fn().mockResolvedValue(undefined),
  };
  const menu = new MenuStore({
    mgmtClient,
    toast,
    getAvailable: () => getMenuNavItems(registry),
  });

  return {
    services: {...services, menu, registry, toast},
    menu,
    toast,
    mgmtClient,
    /** Mounts the Menu tab the way the settings page does once the tab is open. */
    mountSettings: () => {
      const target = document.createElement('div');

      document.body.appendChild(target);

      const instance = mount(MenuSettings, {
        target,
        context: createHostServicesContext({...services, menu, registry, toast}),
      });

      flushSync();

      return {instance, target};
    },
  };
};

export type MenuKit = ReturnType<typeof createMenuKit>;
