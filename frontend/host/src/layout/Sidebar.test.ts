// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {SvelteMap} from 'svelte/reactivity';

const mobileState = vi.hoisted(() => {
  const state: {
    matches: boolean;
    listeners: Set<(event: MediaQueryListEvent) => void>;
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
  } = {
    matches: false,
    listeners: new Set(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };

  state.addEventListener.mockImplementation((_event: string, listener: (event: MediaQueryListEvent) => void) => {
    state.listeners.add(listener);
  });
  state.removeEventListener.mockImplementation((_event: string, listener: (event: MediaQueryListEvent) => void) => {
    state.listeners.delete(listener);
  });

  return state;
});

vi.mock('./breakpoint.js', () => ({
  mobileMediaQuery: vi.fn(() => mobileState),
}));

vi.mock('../runtime/plugin-registry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime/plugin-registry.js')>(),
}));

import {type LoadedPage, PluginRegistry} from '../runtime/plugin-registry.js';
import type {PageListEntry} from '../runtime/plugin-types.js';
import {createPluginCatalogService} from '../services/plugin-catalog.service.js';
import {replacePluginLoadStates, setPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import {appState} from '../state/app.svelte.js';
import Sidebar from './Sidebar.svelte';
import Header from './Header.svelte';
import {SIDEBAR_TOGGLE_ID} from './ids.js';
import {createHostServicesContext} from '../host-services-context.js';
import {hintOf, isHiddenFromAssistiveTech} from '../testing/tooltip-hint.js';
import {createTestLocaleController} from '../testing/test-locale.js';
import type {MenuLayoutV1, MenuState} from './menu/menu-layout.js';

const getPages = vi.fn<() => LoadedPage[]>(() => []);
const pluginRegistry = {getPages} as unknown as PluginRegistry;
const {services, setLocale} = createTestLocaleController();

const emptyBackend = {routes: {}};

function page(name: string, label: string, route: string): LoadedPage {
  const entry: PageListEntry = {
    name,
    version: '1.0.0',
    label,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: emptyBackend,
    type: 'page',
    route,
  };

  return {entry, module: {createInstance: vi.fn()}};
}

// The sidebar draws only Settings until the device has answered, so a test first decides what the device holds.
async function loadMenu(stored: MenuState = null): Promise<void> {
  vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(stored);

  services.menu.clear();

  await services.menu.load();
}

function mountSidebar(
  registry: PluginRegistry = pluginRegistry,
): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(
    Sidebar,
    {
      target,
      context: createHostServicesContext({...services, registry}),
    },
  );

  flushSync();

  return {component, target};
}

function dispatchBreakpoint(matches: boolean): void {
  mobileState.matches = matches;

  for (const listener of [...mobileState.listeners]) {
    listener({matches} as MediaQueryListEvent);
  }
}

function links(target: HTMLElement): {text: string; href: string}[] {
  return [...target.querySelectorAll<HTMLAnchorElement>('.mndw-sidebar__link')].map((a) => ({
    text: a.textContent?.trim() ?? '',
    href: a.getAttribute('href') ?? '',
  }));
}

function activeHrefs(target: HTMLElement): string[] {
  return [...target.querySelectorAll<HTMLAnchorElement>('.mndw-sidebar__link[aria-current="page"]')]
    .map((a) => a.getAttribute('href') ?? '');
}

describe('Sidebar', () => {
  beforeEach(async () => {
    await loadMenu();

    mobileState.matches = false;

    mobileState.listeners.clear();
    mobileState.addEventListener.mockClear();
    mobileState.removeEventListener.mockClear();

    appState.mobileSidebarOpen = false;
    appState.desktopSidebarCollapsed = false;
    appState.locale = 'en';

    replacePluginLoadStates([]);
  });

  afterEach(() => {
    document.body.innerHTML = '';

    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    services.menu.clear();
    vi.clearAllMocks();

    appState.mobileSidebarOpen = false;
    appState.desktopSidebarCollapsed = false;
    appState.locale = 'en';

    replacePluginLoadStates([]);
  });

  describe('with page plugins', () => {
    beforeEach(() => {
      getPages.mockReturnValue([
        page('zeta', 'Traffic', '/traffic'),
        page('beta-status', 'Status', '/beta-status'),
        page('alpha-status', 'Status', '/alpha-status'),
      ]);
    });

    it('keeps Dashboard first, Entware second, sorts plugin links, and Settings last', () => {
      const {component, target} = mountSidebar();

      expect(links(target)).toEqual([
        {text: 'Dashboard', href: '/'},
        {text: 'Entware', href: '/packages'},
        {text: 'Status', href: '/alpha-status'},
        {text: 'Status', href: '/beta-status'},
        {text: 'Traffic', href: '/traffic'},
        {text: 'Settings', href: '/settings'},
      ]);

      void unmount(component);
    });

    it('draws the shared bar on the nav, contains overscroll there and keeps the links on one plain child', () => {
      const {component, target} = mountSidebar();
      const nav = target.querySelector<HTMLElement>('nav.mndw-sidebar');

      expect(nav?.shadowRoot).not.toBeNull();
      expect(nav?.style.overscrollBehavior).toBe('contain');
      expect(nav?.children).toHaveLength(1);
      expect(nav?.firstElementChild?.className).toBe('mndw-sidebar__list');

      void unmount(component);
    });

    it('renders a separator before plugin links', () => {
      const {component, target} = mountSidebar();

      const separator = target.querySelector('hr.mndw-sidebar__separator');

      expect(separator).not.toBeNull();
      expect(separator?.tagName).toBe('HR');
      expect(separator?.textContent).toBe('');
      // Each plugin link sits in its own tooltip, which only shows a hint for a failed page.
      expect(separator?.nextElementSibling?.querySelector('a')?.getAttribute('href')).toBe('/alpha-status');

      void unmount(component);
    });

    it('updates navigation labels after a locale commit', async () => {
      const {component, target} = mountSidebar();

      await setLocale('ru');
      flushSync();

      expect(appState.locale).toBe('ru');
      expect(links(target).map(({text}) => text)).toEqual([
        'Дашборд',
        'Entware',
        'Status',
        'Status',
        'Traffic',
        'Настройки',
      ]);

      void unmount(component);
    });
  });

  describe('without page plugins', () => {
    beforeEach(() => {
      getPages.mockReturnValue([]);
    });

    it('names the nav landmark', () => {
      const {component, target} = mountSidebar();

      expect(target.querySelector('nav')?.getAttribute('aria-label')).toBe('Main menu');

      void unmount(component);
    });

    it('omits the separator and shows only Dashboard, Entware and Settings', () => {
      const {component, target} = mountSidebar();

      expect(target.querySelector('.mndw-sidebar__separator')).toBeNull();
      expect(links(target)).toEqual([
        {text: 'Dashboard', href: '/'},
        {text: 'Entware', href: '/packages'},
        {text: 'Settings', href: '/settings'},
      ]);

      void unmount(component);
    });

    it('lists a page that is still loading without the warning, and warns when it fails', () => {
      const loadingPage = page('loading-page', 'Loading page', '/loading-page');

      replacePluginLoadStates([loadingPage.entry]);

      const {component, target} = mountSidebar();
      const link = (): HTMLAnchorElement | null => target.querySelector<HTMLAnchorElement>('a[href="/loading-page"]');

      expect(link()?.textContent ?? '').toContain('Loading page');
      expect(link()?.querySelector('mndw-icon[name="circle-alert"]')).toBeNull();
      expect(hintOf(link())).toBe('');

      setPluginLoadState('loading-page', 'failed', 'timeout');
      flushSync();

      expect(link()?.querySelector('mndw-icon[name="circle-alert"]')).not.toBeNull();

      void unmount(component);
    });

    it('lists failed pages with an accessible warning until they load', () => {
      const failedPage = page('failed-page', 'Failed page', '/failed-page');

      replacePluginLoadStates([failedPage.entry]);
      setPluginLoadState('failed-page', 'failed', 'error');

      const {component, target} = mountSidebar();
      const link = target.querySelector<HTMLAnchorElement>('a[href="/failed-page"]');
      const warning = link?.querySelector('mndw-icon[name="circle-alert"]');

      expect(link).not.toBeNull();
      expect(link?.textContent ?? '').toContain('Failed page');
      expect(warning?.getAttribute('title')).toBeNull();
      expect(hintOf(link)).toBe('Page failed to load');
      expect(isHiddenFromAssistiveTech(link)).toBe(false);
      expect(link?.querySelector('.mndw-visually-hidden')?.textContent).toBe('Page failed to load');

      getPages.mockReturnValue([failedPage]);
      setPluginLoadState('failed-page', 'loaded');
      flushSync();

      expect(target.querySelector('a[href="/failed-page"] mndw-icon[name="circle-alert"]')).toBeNull();

      void unmount(component);
    });

    it('omits a dedupe-rejected page with a duplicate route', () => {
      const acceptedPage = page('accepted-page', 'Accepted page', '/shared');
      const rejectedPage = page('rejected-page', 'Rejected page', '/shared');

      getPages.mockReturnValue([acceptedPage]);
      replacePluginLoadStates([acceptedPage.entry, rejectedPage.entry]);
      setPluginLoadState('accepted-page', 'loaded');
      setPluginLoadState('rejected-page', 'not-runnable');

      const {component, target} = mountSidebar();

      expect(links(target)).toContainEqual({text: 'Accepted page', href: '/shared'});
      expect(links(target)).not.toContainEqual({text: 'Rejected page', href: '/shared'});

      void unmount(component);
    });

    it('marks only Dashboard active at the root route', () => {
      window.history.replaceState(null, '', '/');

      const {component, target} = mountSidebar();

      expect(activeHrefs(target)).toEqual(['/']);
      expect(target.querySelector('a[href="/"]')?.classList.contains('active')).toBe(true);

      void unmount(component);
    });

    it('marks Settings active for a nested settings route', () => {
      window.history.replaceState(null, '', '/settings/plugins');

      const {component, target} = mountSidebar();

      expect(activeHrefs(target)).toEqual(['/settings']);
      expect(target.querySelector('a[href="/settings"]')?.classList.contains('active')).toBe(true);

      void unmount(component);
    });

    it('does not mark Dashboard active for another route', () => {
      window.history.replaceState(null, '', '/packages');

      const {component, target} = mountSidebar();

      expect(activeHrefs(target)).toEqual(['/packages']);

      void unmount(component);
    });

    it('closes an open mobile drawer when any sidebar link is clicked', () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = true;

      const {component, target} = mountSidebar();

      target.querySelector<HTMLAnchorElement>('.mndw-sidebar__link')?.click();

      expect(appState.mobileSidebarOpen).toBe(false);

      void unmount(component);
    });

    it('keeps the drawer open when a sidebar link is clicked on desktop', () => {
      mobileState.matches = false;

      const {component, target} = mountSidebar();

      target.querySelector<HTMLAnchorElement>('.mndw-sidebar__link')?.click();

      expect(appState.desktopSidebarCollapsed).toBe(false);

      void unmount(component);
    });

    it('closes the open mobile drawer on Escape', () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = true;

      const {component} = mountSidebar();

      window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
      flushSync();

      expect(appState.mobileSidebarOpen).toBe(false);
      void unmount(component);
    });

    it('keeps focus inside the open mobile drawer', () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = true;

      const outside = document.createElement('button');

      document.body.appendChild(outside);

      const {component, target} = mountSidebar();

      flushSync();
      outside.focus();

      expect(target.querySelector('.mndw-sidebar')?.contains(document.activeElement)).toBe(true);
      void unmount(component);
      outside.remove();
    });

    it('does not trap focus on desktop', () => {
      mobileState.matches = false;

      const outside = document.createElement('button');

      document.body.appendChild(outside);

      const {component} = mountSidebar();

      outside.focus();

      expect(document.activeElement).toBe(outside);
      void unmount(component);
      outside.remove();
    });

    it('keeps the same nav element across open and close so the slide transition plays', () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = false;

      const {component, target} = mountSidebar();
      const closedNav = target.querySelector('.mndw-sidebar');

      appState.mobileSidebarOpen = true;

      flushSync();

      expect(target.querySelector('.mndw-sidebar')).toBe(closedNav);
      expect(closedNav?.classList.contains('mobile-collapsed')).toBe(false);
      void unmount(component);
    });

    it('makes the collapsed mobile nav inert and the open one interactive', () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = false;

      const {component, target} = mountSidebar();
      const nav = target.querySelector('.mndw-sidebar');

      expect(nav?.hasAttribute('inert')).toBe(true);

      appState.mobileSidebarOpen = true;

      flushSync();
      expect(nav?.hasAttribute('inert')).toBe(false);

      void unmount(component);
    });

    it('makes the collapsed desktop nav inert and the expanded one interactive', () => {
      mobileState.matches = false;
      appState.desktopSidebarCollapsed = false;

      const {component, target} = mountSidebar();
      const nav = target.querySelector('.mndw-sidebar');

      expect(nav?.hasAttribute('inert')).toBe(false);

      appState.desktopSidebarCollapsed = true;

      flushSync();
      expect(nav?.hasAttribute('inert')).toBe(true);

      appState.desktopSidebarCollapsed = false;

      flushSync();
      expect(nav?.hasAttribute('inert')).toBe(false);

      void unmount(component);
    });

    it('moves focus to the menu toggle when a focused desktop sidebar collapses', async () => {
      mobileState.matches = false;

      const {component, target} = mountSidebar();
      const header = mount(
        Header,
        {
          target,
          context: createHostServicesContext({...services, registry: pluginRegistry}),
        },
      );
      const link = target.querySelector<HTMLAnchorElement>('.mndw-sidebar__link');
      const menu = target.querySelector<HTMLElement>(`#${SIDEBAR_TOGGLE_ID}`);

      link?.focus();
      expect(document.activeElement).toBe(link);

      menu?.click();
      flushSync();
      await Promise.resolve();

      expect(appState.desktopSidebarCollapsed).toBe(true);
      expect(document.activeElement).toBe(menu);

      await unmount(header);
      await unmount(component);
    });

    it('moves focus to the menu toggle when the focused sidebar becomes inert at the mobile breakpoint', async () => {
      mobileState.matches = false;

      const {component, target} = mountSidebar();
      const header = mount(
        Header,
        {
          target,
          context: createHostServicesContext({...services, registry: pluginRegistry}),
        },
      );
      const link = target.querySelector<HTMLAnchorElement>('.mndw-sidebar__link');
      const menu = target.querySelector<HTMLElement>(`#${SIDEBAR_TOGGLE_ID}`);

      link?.focus();
      expect(document.activeElement).toBe(link);

      dispatchBreakpoint(true);
      flushSync();
      await Promise.resolve();

      const nav = target.querySelector('.mndw-sidebar');

      expect(nav?.hasAttribute('inert')).toBe(true);
      expect(document.activeElement).toBe(menu);

      await unmount(header);
      await unmount(component);
    });

    it('moves focus to the link of the current page when the mobile menu opens', async () => {
      window.history.replaceState(null, '', '/settings');

      mobileState.matches = true;
      appState.mobileSidebarOpen = false;

      const toggle = document.createElement('button');

      document.body.appendChild(toggle);
      toggle.focus();

      const {component, target} = mountSidebar();

      appState.mobileSidebarOpen = true;

      flushSync();
      await Promise.resolve();

      const nav = target.querySelector('.mndw-sidebar');

      expect(nav?.hasAttribute('inert')).toBe(false);
      expect(document.activeElement).toBe(nav?.querySelector('a[href="/settings"]'));

      appState.mobileSidebarOpen = false;

      flushSync();
      expect(document.activeElement).toBe(toggle);

      void unmount(component);
      toggle.remove();
    });

    it('returns focus to the menu toggle when a drawer link closes it', async () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = false;

      const toggle = document.createElement('button');

      document.body.appendChild(toggle);
      toggle.focus();

      const {component, target} = mountSidebar();

      appState.mobileSidebarOpen = true;

      flushSync();
      await Promise.resolve();

      const link = target.querySelector<HTMLAnchorElement>('.mndw-sidebar__link');

      link?.focus();
      link?.click();
      flushSync();

      expect(document.activeElement).toBe(toggle);
      void unmount(component);
      toggle.remove();
    });

    it('closes the open mobile menu when the window becomes wide, and keeps the desktop menu as it was', () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = true;

      const {component, target} = mountSidebar();

      dispatchBreakpoint(false);
      flushSync();

      expect(appState.mobileSidebarOpen).toBe(false);
      expect(appState.desktopSidebarCollapsed).toBe(false);
      expect(target.querySelector('.mndw-sidebar')?.classList.contains('collapsed')).toBe(false);
      expect(target.querySelector('.mndw-sidebar')?.classList.contains('mobile-collapsed')).toBe(false);

      void unmount(component);
    });

    it('closes the open mobile menu when the page changes without a click on a link, as Back does', () => {
      const path = new SvelteMap([['now', '/']]);
      const current = vi.spyOn(services.router, 'current', 'get').mockImplementation(() =>
        ({
          route: {pathname: path.get('now')},
        }) as typeof services.router.current
      );

      mobileState.matches = true;
      appState.mobileSidebarOpen = true;

      const {component} = mountSidebar();

      try {
        flushSync();
        expect(appState.mobileSidebarOpen).toBe(true);

        path.set('now', '/settings');
        flushSync();

        expect(appState.mobileSidebarOpen).toBe(false);
      } finally {
        // A failed expectation must not leave the faked router to the tests after this one.
        current.mockRestore();
        void unmount(component);
      }
    });
  });

  describe('menu from the device', () => {
    const stored = (items: MenuLayoutV1['items']): MenuLayoutV1 => ({version: 1, items});

    beforeEach(() => {
      getPages.mockReturnValue([
        page('traffic', 'Traffic', '/traffic'),
        page('wifi', 'Wi-Fi', '/wifi'),
      ]);
    });

    it('draws only Settings until the device has answered', () => {
      services.menu.clear();

      const {component, target} = mountSidebar();

      expect(links(target)).toEqual([{text: 'Settings', href: '/settings'}]);

      void unmount(component);
    });

    it('draws the default menu when the stored one cannot be read', async () => {
      vi.spyOn(services.mgmtClient, 'getMenu').mockRejectedValue(new Error('offline'));
      services.menu.clear();

      await services.menu.load();

      const {component, target} = mountSidebar();

      expect(links(target).map(({href}) => href)).toEqual(['/', '/packages', '/traffic', '/wifi', '/settings']);

      void unmount(component);
    });

    it('draws groups, separators and items in the stored order', async () => {
      await loadMenu(stored([
        {
          kind: 'item',
          id: 'plugin:wifi',
        },
        {
          kind: 'separator',
          id: 's-one',
        },
        {
          kind: 'group',
          id: 'g-net',
          title: 'Network',
          items: [{kind: 'item', id: 'host:dashboard'}, {kind: 'separator', id: 's-in'}, {kind: 'item',
            id: 'plugin:traffic'}],
        },
      ]));

      const {component, target} = mountSidebar();
      const header = target.querySelector<HTMLButtonElement>('button.mndw-sidebar__group');
      const panel = target.querySelector<HTMLElement>('[role="group"]');

      expect(links(target).map(({href}) => href)).toEqual(['/wifi', '/', '/traffic', '/packages', '/settings']);
      expect(target.querySelectorAll('hr.mndw-sidebar__separator')).toHaveLength(2);
      expect(header?.textContent?.trim()).toBe('Network');
      expect(header?.getAttribute('aria-expanded')).toBe('true');
      expect(header?.getAttribute('aria-controls')).toBe(panel?.id);
      expect(panel?.getAttribute('aria-labelledby')).toBe(header?.id);
      expect([...panel?.querySelectorAll('a') ?? []].map((link) => link.getAttribute('href'))).toEqual([
        '/',
        '/traffic',
      ]);

      void unmount(component);
    });

    it('draws the icon of a group before its title, and an empty place for a group without one', async () => {
      await loadMenu(stored([
        {
          kind: 'group',
          id: 'g-net',
          title: 'Network',
          icon: 'network',
          items: [{kind: 'item', id: 'plugin:wifi'}],
        },
        {
          kind: 'group',
          id: 'g-old',
          title: 'Old',
          icon: 'upload:0123456789ab',
          items: [{kind: 'item', id: 'plugin:traffic'}],
        },
        {
          kind: 'group',
          id: 'g-plain',
          title: 'Plain',
          items: [{kind: 'item', id: 'host:packages'}],
        },
      ]));

      const {component, target} = mountSidebar();
      const headers = [...target.querySelectorAll<HTMLButtonElement>('button.mndw-sidebar__group')];
      const icons = headers.map((header) =>
        header.querySelector('mndw-icon:not(.mndw-sidebar__chevron)')?.getAttribute('name')
      );

      expect(icons).toEqual(['network', undefined, undefined]);
      expect(headers[0].firstElementChild?.getAttribute('name')).toBe('network');

      // An unknown reference and no reference both keep the box, so the titles stand in one column.
      for (const header of headers.slice(1)) {
        const box = header.firstElementChild;

        expect(box?.classList.contains('menu-icon')).toBe(true);
        expect(box?.classList.contains('menu-icon--mask')).toBe(false);
        expect(box?.getAttribute('aria-hidden')).toBe('true');
      }

      void unmount(component);
    });

    it('draws an uploaded icon from the library as a mask of its bytes, never as markup', async () => {
      await loadMenu(stored([
        {
          kind: 'group',
          id: 'g-net',
          title: 'Network',
          icon: 'upload:0123456789ab',
          items: [{kind: 'item', id: 'plugin:wifi'}],
        },
      ]));
      vi.spyOn(services.mgmtClient, 'getMenuIcons').mockResolvedValueOnce([
        {
          id: '0123456789ab',
          name: 'router',
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0"/></svg>',
        },
      ]);
      await services.menu.loadIcons();

      const {component, target} = mountSidebar();
      const mask = target.querySelector<HTMLElement>('button.mndw-sidebar__group > span.menu-icon');

      expect(mask?.getAttribute('aria-hidden')).toBe('true');
      expect(mask?.style.getPropertyValue('mask-image')).toMatch(
        /^url\("data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"\)$/u,
      );
      expect(target.querySelector('svg')).toBeNull();

      void unmount(component);
    });

    it('draws a separator only between two drawn rows of its container', async () => {
      await loadMenu(stored([
        {kind: 'separator', id: 's-first'},
        {kind: 'item', id: 'host:dashboard'},
        {kind: 'item', id: 'host:packages'},
        {kind: 'item', id: 'plugin:wifi'},
        {kind: 'separator', id: 's-a'},
        {kind: 'separator', id: 's-b'},
        {kind: 'group', id: 'g-gone', title: 'Gone', items: [{kind: 'item', id: 'plugin:removed'}]},
        {kind: 'item', id: 'plugin:traffic'},
        {kind: 'separator', id: 's-last'},
      ]));

      const {component, target} = mountSidebar();

      expect(target.querySelectorAll('hr.mndw-sidebar__separator')).toHaveLength(1);
      expect(target.querySelector('button.mndw-sidebar__group')).toBeNull();

      void unmount(component);
    });

    it('closes and opens a group, and keeps the state of this browser', async () => {
      await loadMenu(stored([
        {kind: 'group', id: 'g-net', title: 'Network', items: [{kind: 'item', id: 'plugin:wifi'}]},
      ]));

      const {component, target} = mountSidebar();
      const header = target.querySelector<HTMLButtonElement>('button.mndw-sidebar__group');
      const panel = target.querySelector<HTMLElement>('[role="group"]');

      header?.click();
      flushSync();

      expect(header?.getAttribute('aria-expanded')).toBe('false');
      expect(panel?.hidden).toBe(true);
      expect(window.localStorage.getItem('mndw:menu:collapsed')).toBe('["g-net"]');

      header?.click();
      flushSync();

      expect(header?.getAttribute('aria-expanded')).toBe('true');
      expect(panel?.hidden).toBe(false);
      expect(window.localStorage.getItem('mndw:menu:collapsed')).toBe('[]');

      void unmount(component);
    });

    it('does not close the mobile drawer when a group header is clicked', async () => {
      mobileState.matches = true;
      appState.mobileSidebarOpen = true;

      await loadMenu(stored([
        {kind: 'group', id: 'g-net', title: 'Network', items: [{kind: 'item', id: 'plugin:wifi'}]},
      ]));

      const {component, target} = mountSidebar();

      target.querySelector<HTMLButtonElement>('button.mndw-sidebar__group')?.click();
      flushSync();

      expect(appState.mobileSidebarOpen).toBe(true);

      void unmount(component);
    });

    it('shows a closed group that holds the current page as the active one', async () => {
      window.history.replaceState(null, '', '/wifi');

      await loadMenu(stored([
        {kind: 'group', id: 'g-net', title: 'Network', items: [{kind: 'item', id: 'plugin:wifi'}]},
      ]));

      const {component, target} = mountSidebar();
      const header = target.querySelector<HTMLButtonElement>('button.mndw-sidebar__group');

      expect(header?.classList.contains('active')).toBe(false);

      header?.click();
      flushSync();

      expect(header?.getAttribute('aria-expanded')).toBe('false');
      expect(header?.classList.contains('active')).toBe(true);

      void unmount(component);
    });

    it('moves focus to the header of a closed group that holds the current page', async () => {
      window.history.replaceState(null, '', '/wifi');

      mobileState.matches = true;

      await loadMenu(stored([
        {kind: 'item', id: 'plugin:traffic'},
        {kind: 'group', id: 'g-net', title: 'Network', items: [{kind: 'item', id: 'plugin:wifi'}]},
      ]));

      const {component, target} = mountSidebar();
      const header = target.querySelector<HTMLButtonElement>('button.mndw-sidebar__group');

      header?.click();
      flushSync();

      appState.mobileSidebarOpen = true;

      flushSync();
      await Promise.resolve();

      expect(document.activeElement).toBe(header);

      void unmount(component);
    });

    it('opens a stored closed group when the page inside it is the current one', async () => {
      window.localStorage.setItem('mndw:menu:collapsed', '["g-net"]');
      window.history.replaceState(null, '', '/wifi');

      await loadMenu(stored([
        {kind: 'group', id: 'g-net', title: 'Network', items: [{kind: 'item', id: 'plugin:wifi'}]},
      ]));

      const {component, target} = mountSidebar();

      expect(target.querySelector('button.mndw-sidebar__group')?.getAttribute('aria-expanded')).toBe('true');

      void unmount(component);
    });

    it('opens a closed group when its current page arrives after the menu', async () => {
      const registry = new PluginRegistry({catalog: createPluginCatalogService()});

      window.history.replaceState(null, '', '/wifi');

      await loadMenu(stored([
        {kind: 'group', id: 'g-net', title: 'Network', items: [{kind: 'item', id: 'plugin:wifi'}]},
      ]));
      services.menu.setCollapsed('g-net', true);

      const {component, target} = mountSidebar(registry);

      expect(target.querySelector('button.mndw-sidebar__group')).toBeNull();

      registry.register(page('wifi', 'Wi-Fi', '/wifi'));
      flushSync();

      expect(target.querySelector('button.mndw-sidebar__group')?.getAttribute('aria-expanded')).toBe('true');

      void unmount(component);
    });
  });

  it('marks a plugin parent active for a nested plugin route', () => {
    getPages.mockReturnValue([
      page('traffic', 'Traffic', '/traffic'),
    ]);
    window.history.replaceState(null, '', '/traffic/details');

    const {component, target} = mountSidebar();

    expect(activeHrefs(target)).toEqual(['/traffic']);
    expect(target.querySelector('a[href="/traffic"]')?.classList.contains('active')).toBe(true);

    void unmount(component);
  });
});
