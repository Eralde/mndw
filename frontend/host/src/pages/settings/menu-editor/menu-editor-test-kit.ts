import {flushSync, mount} from 'svelte';
import {vi} from 'vitest';
import {createHostServicesContext} from '../../../host-services-context.js';
import type {UploadedMenuIcon} from '../../../layout/menu/menu-icon-library.js';
import type {MenuState} from '../../../layout/menu/menu-layout.js';
import {MenuStore, getMenuNavItems} from '../../../layout/menu/menu-store.svelte.js';
import type {LoadedPage, PluginRegistry} from '../../../runtime/plugin-registry.js';
import type {PageListEntry} from '../../../runtime/plugin-types.js';
import type {MenuIconUploadResult} from '../../../services/mgmt-client.js';
import MenuSettings from './MenuSettings.svelte';
import {ToastStore} from '../../../services/toast/toast.svelte.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';

export interface MenuKitOptions {
  /** What the device holds; `null` is "nothing stored". */
  stored?: MenuState;
  /** Page plugins as `[name, label]`. */
  pages?: ReadonlyArray<readonly [string, string]>;
  /** The icon library on the device. */
  icons?: UploadedMenuIcon[];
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
    getMenuIcons: vi.fn<() => Promise<UploadedMenuIcon[]>>().mockResolvedValue(options.icons ?? []),
    uploadMenuIcon: vi.fn<(name: string, svg: string) => Promise<MenuIconUploadResult>>(),
    deleteMenuIcon: vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined),
  };
  const menu = new MenuStore({
    mgmtClient,
    toast,
    getAvailable: () => getMenuNavItems(registry),
  });

  return {
    services: {...services, menu, registry, toast},
    /** The host services as a component context, for mounting a part of the editor on its own. */
    context: () => createHostServicesContext({...services, menu, registry, toast}),
    menu,
    toast,
    mgmtClient,
    /** Mounts the Menu tab the way the settings page does once the tab is open. */
    mountSettings: () => {
      const target = document.createElement('div');

      document.body.appendChild(target);

      const instance = mount(
        MenuSettings,
        {
          target,
          context: createHostServicesContext({...services, menu, registry, toast}),
        },
      );

      flushSync();

      return {instance, target};
    },
  };
};

export type MenuKit = ReturnType<typeof createMenuKit>;

/** Picks a file in the upload button under `root`, as the file dialog would, and waits until the upload is over. */
export const pickIconFile = async (root: ParentNode, file: File): Promise<void> => {
  const input = root.querySelector<HTMLInputElement>('.icon-upload input[type="file"]');

  if (input === null) {
    throw new Error('no upload button');
  }

  Object.defineProperty(input, 'files', {configurable: true, value: [file]});
  input.dispatchEvent(new Event('change', {bubbles: true}));
  flushSync();

  await vi.waitFor(() => {
    flushSync();

    if (root.querySelector('.icon-upload mndw-spinner') !== null) {
      throw new Error('still uploading');
    }
  });
};
