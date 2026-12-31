// @vitest-environment happy-dom
import {of} from 'rxjs';
import {defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

const {events, logout} = vi.hoisted(() => {
  const eventLog: string[] = [];
  const logoutMock = vi.fn(() => {
    eventLog.push('logout-start');

    return of(undefined);
  });

  return {events: eventLog, logout: logoutMock};
});

vi.mock('../services/rci.service.js', () => ({
  createRciService: () => ({logout}),
}));

import Header from './Header.svelte';
import {SIDEBAR_ID, SIDEBAR_TOGGLE_ID} from './ids.js';
import {appState} from '../state/app.svelte.js';
import {createHostServices} from '../host-services.js';
import {createHostServicesContext} from '../host-services-context.js';
import {addGroup} from './menu/menu-layout.js';
import {FALLBACK_DEVICE_INFO} from '../constants.js';
import {hintOf, isHiddenFromAssistiveTech} from '../testing/tooltip-hint.js';

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

function restoreMatchMedia(): void {
  if (originalMatchMedia === undefined) {
    Reflect.deleteProperty(window, 'matchMedia');
  } else {
    Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  }
}

interface ColorScheme {
  setDark: (dark: boolean) => void;
}

// Answers the dark-scheme query with the given OS setting and any other query with `false`.
function stubColorScheme(initialDark: boolean): ColorScheme {
  let dark = initialDark;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const darkList = {
    get matches(): boolean {
      return dark;
    },
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.delete(listener);
    },
  };
  const otherList = {matches: false, addEventListener: () => {}, removeEventListener: () => {}};

  vi.stubGlobal(
    'matchMedia',
    (query: string) => (query === '(prefers-color-scheme: dark)' ? darkList : otherList),
  );

  return {
    setDark: (value) => {
      dark = value;

      for (const listener of [...listeners]) {
        listener({matches: dark} as MediaQueryListEvent);
      }
    },
  };
}

// Answers the phone-width query with the given state; the dark-scheme query stays false.
function stubMobileViewport(initialMobile = true): {setMobile: (mobile: boolean) => void} {
  let mobile = initialMobile;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const mobileList = {
    get matches(): boolean {
      return mobile;
    },
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.delete(listener);
    },
  };
  const otherList = {matches: false, addEventListener: () => {}, removeEventListener: () => {}};

  vi.stubGlobal('matchMedia', (query: string) => (query.includes('max-width') ? mobileList : otherList));

  return {
    setMobile: (value) => {
      mobile = value;

      for (const listener of [...listeners]) {
        listener({matches: mobile} as MediaQueryListEvent);
      }
    },
  };
}

// `mndw-icon` reflects `name` to its attribute after a Lit update, so wait for it before reading.
async function iconName(toggle: Element | null): Promise<string | null | undefined> {
  const icon = toggle?.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>('mndw-icon');

  await icon?.updateComplete;

  return icon?.getAttribute('name');
}

interface ToggleState {
  icon: string | null | undefined;
  title: string | null | undefined;
}

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  events.length = 0;

  logout.mockClear();

  appState.locale = 'en';
  appState.localeSwitchPending = false;
  appState.mobileSidebarOpen = false;
  appState.desktopSidebarCollapsed = false;
  appState.deviceInfo = null;

  restoreMatchMedia();

  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Header locale controls', () => {
  it('offers one language selector that names the languages the way Settings does', () => {
    const setLocale = vi.fn().mockResolvedValue(undefined);
    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(
      Header,
      {
        target,
        context: createHostServicesContext({...services, locale: {...services.locale, setLocale}}),
      },
    );
    const select = target.querySelector<HTMLElement & {value: string}>('.mndw-header__locale-select');
    const options = [...target.querySelectorAll('mndw-option')];

    expect(select).not.toBeNull();
    expect(select?.value).toBe('en');
    expect(options.map((option) => option.textContent?.trim())).toEqual(['English', 'Русский']);
    expect(options.map((option) => option.getAttribute('value'))).toEqual(['en', 'ru']);

    if (select === null) {
      throw new Error('locale select not rendered');
    }

    select.value = 'ru';

    select.dispatchEvent(new Event('change', {bubbles: true}));
    expect(setLocale).toHaveBeenCalledWith('ru');
    void unmount(component);
  });

  it('keeps the language names in their own language whatever the interface language is', async () => {
    const services = createHostServices({setUiLocale: (locale) => {
      appState.locale = locale;
    }});
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    try {
      await services.locale.setLocale('ru');
      flushSync();

      expect([...target.querySelectorAll('mndw-option')].map((option) => option.textContent?.trim())).toEqual([
        'English',
        'Русский',
      ]);
    } finally {
      await unmount(component);
      await services.locale.setLocale('en');
    }
  });

  it('shows the short codes on a phone, where the header has no room for names, and keeps the accessible name', () => {
    stubMobileViewport();

    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    try {
      flushSync();

      expect([...target.querySelectorAll('mndw-option')].map((option) => option.textContent?.trim())).toEqual([
        'EN',
        'RU',
      ]);
      expect(target.querySelector<HTMLElement & {label: string}>('.mndw-header__locale-select')?.label).toBe(
        'Language',
      );
    } finally {
      void unmount(component);
    }
  });

  it('switches between names and codes when the window crosses the phone breakpoint', async () => {
    const viewport = stubMobileViewport(false);
    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});
    const optionTexts = (): Array<string | undefined> =>
      [...target.querySelectorAll('mndw-option')].map((option) => option.textContent?.trim());
    // What the closed control shows, which is rebuilt from the options when their text changes.
    const triggerText = async (): Promise<string | undefined> => {
      const select = target.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
        '.mndw-header__locale-select',
      );

      await select?.updateComplete;

      return select?.shadowRoot?.querySelector('[part="value"]')?.textContent?.trim();
    };

    try {
      flushSync();
      expect(optionTexts()).toEqual(['English', 'Русский']);
      expect(await triggerText()).toBe('English');

      viewport.setMobile(true);
      flushSync();
      expect(optionTexts()).toEqual(['EN', 'RU']);
      await vi.waitFor(async () => expect(await triggerText()).toBe('EN'));

      viewport.setMobile(false);
      flushSync();
      expect(optionTexts()).toEqual(['English', 'Русский']);
      await vi.waitFor(async () => expect(await triggerText()).toBe('English'));
    } finally {
      void unmount(component);
    }
  });

  it('keeps language selector focus through an atomic locale switch', async () => {
    const switchControl: {finish?: () => void} = {};
    const switching = new Promise<void>((resolve) => {
      switchControl.finish = resolve;
    });
    const setLocale = vi.fn(async (locale: string): Promise<void> => {
      appState.localeSwitchPending = true;

      flushSync();
      await switching;
      appState.locale = locale;
      appState.localeSwitchPending = false;

      flushSync();
    });
    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(
      Header,
      {
        target,
        context: createHostServicesContext({...services, locale: {...services.locale, setLocale}}),
      },
    );
    const select = target.querySelector<
      HTMLElement & {value: string; disabled: boolean; updateComplete: Promise<unknown>}
    >('.mndw-header__locale-select');

    expect(select).not.toBeNull();
    await select?.updateComplete;
    select?.focus();

    if (select === null) {
      throw new Error('locale select not rendered');
    }

    select.value = 'ru';

    select.dispatchEvent(new Event('change', {bubbles: true}));
    flushSync();

    expect(select?.disabled).toBe(false);
    expect(select?.getAttribute('aria-busy')).toBe('true');
    expect(document.activeElement).toBe(select);

    switchControl.finish?.();
    await setLocale.mock.results[0]?.value;
    flushSync();

    expect(select?.disabled).toBe(false);
    expect(select?.getAttribute('aria-busy')).toBe('false');
    expect(document.activeElement).toBe(select);

    void unmount(component);
  });

  it('updates translated header labels after a locale commit', async () => {
    const target = document.createElement('div');
    const services = createHostServices({setUiLocale: (locale) => {
      appState.locale = locale;
    }});

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    try {
      expect(target.querySelector('.mndw-header__logout')?.textContent?.trim()).toBe('Log out');

      await services.locale.setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-header__logout')?.textContent?.trim()).toBe('Выйти');
      expect(target.querySelector<HTMLElement & {value: string}>('.mndw-header__locale-select')?.value).toBe('ru');
    } finally {
      await unmount(component);
      await services.locale.setLocale('en');
    }
  });

  it('renders the theme toggle as an icon for the theme the click switches to', async () => {
    stubColorScheme(true);

    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);
    services.theme.initTheme();

    const component = mount(Header, {target, context: createHostServicesContext(services)});
    const toggle = target.querySelector('.mndw-header__theme-toggle');

    try {
      flushSync();
      expect(await iconName(toggle)).toBe('sun');
      expect(toggle?.textContent?.trim()).toBe('');

      services.theme.setThemePreference('light');
      flushSync();
      expect(await iconName(toggle)).toBe('moon');
    } finally {
      await unmount(component);
      localStorage.clear();
    }
  });

  const walkThemeToggle = async (): Promise<{states: ToggleState[]; applied: Array<string | undefined>}> => {
    const services = createHostServices();
    const target = document.createElement('div');
    const originalTheme = appState.theme;

    document.body.appendChild(target);
    localStorage.clear();
    services.theme.initTheme();

    appState.theme = services.theme.getTheme();

    const stop = services.theme.subscribeTheme((theme) => {
      appState.theme = theme;
    });
    const component = mount(Header, {target, context: createHostServicesContext(services)});
    const toggle = target.querySelector<HTMLElement>('.mndw-header__theme-toggle');
    const states: ToggleState[] = [];
    const applied: Array<string | undefined> = [];

    try {
      flushSync();

      for (let index = 0; index < 4; index += 1) {
        states.push({
          icon: await iconName(toggle),
          title: hintOf(toggle),
        });
        toggle?.click();
        flushSync();
        applied.push(document.documentElement.dataset.theme);
      }

      expect(target.querySelectorAll('.mndw-header__theme-toggle')).toHaveLength(1);
    } finally {
      stop();
      await unmount(component);

      appState.theme = originalTheme;

      localStorage.clear();
    }

    return {states, applied};
  };

  it('on a light OS the default click goes dark, then back to light, then to System, and each title and icon match', async () => {
    stubColorScheme(false);

    const {states, applied} = await walkThemeToggle();

    expect(states).toEqual([
      {icon: 'moon', title: 'Switch to dark theme'},
      {icon: 'sun', title: 'Switch to light theme'},
      {icon: 'moon', title: 'Switch to system theme'},
      {icon: 'moon', title: 'Switch to dark theme'},
    ]);
    expect(applied).toEqual(['dark', 'light', 'light', 'dark']);
  });

  it('on a dark OS the default click goes light, then back to dark, then to System, and each title and icon match', async () => {
    stubColorScheme(true);

    const {states, applied} = await walkThemeToggle();

    expect(states).toEqual([
      {icon: 'sun', title: 'Switch to light theme'},
      {icon: 'moon', title: 'Switch to dark theme'},
      {icon: 'sun', title: 'Switch to system theme'},
      {icon: 'sun', title: 'Switch to light theme'},
    ]);
    expect(applied).toEqual(['light', 'dark', 'dark', 'light']);
  });

  it('updates the tooltip and icon when the OS theme changes while the header is open', async () => {
    const scheme = stubColorScheme(false);
    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);
    localStorage.clear();
    services.theme.initTheme();

    const component = mount(Header, {target, context: createHostServicesContext(services)});
    const toggle = target.querySelector('.mndw-header__theme-toggle');

    try {
      flushSync();
      expect(hintOf(toggle)).toBe('Switch to dark theme');

      scheme.setDark(true);
      flushSync();
      expect(hintOf(toggle)).toBe('Switch to light theme');
      expect(await iconName(toggle)).toBe('sun');
    } finally {
      await unmount(component);
      localStorage.clear();
    }
  });

  it('names the current theme choice for assistive tech and the next step in the tooltip', async () => {
    stubColorScheme(false);

    const services = createHostServices();
    const target = document.createElement('div');

    document.body.appendChild(target);
    localStorage.clear();
    services.theme.initTheme();

    const component = mount(Header, {target, context: createHostServicesContext(services)});
    const toggle = target.querySelector('.mndw-header__theme-toggle');
    const states: Array<[string, string]> = [];

    try {
      // The header subscribes in an effect; the first choice below must not run before it.
      flushSync();

      for (const preference of ['dark', 'light', 'system'] as const) {
        services.theme.setThemePreference(preference);
        flushSync();
        states.push([toggle?.getAttribute('aria-label') ?? '', hintOf(toggle) ?? '']);
      }

      expect(states).toEqual([
        ['Color theme: Dark', 'Switch to light theme'],
        ['Color theme: Light', 'Switch to system theme'],
        ['Color theme: System', 'Switch to dark theme'],
      ]);
    } finally {
      await unmount(component);
      localStorage.clear();
    }
  });

  it('keeps the theme and logout buttons in the accessibility tree next to their hints', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(createHostServices())});

    try {
      flushSync();

      for (const selector of ['.mndw-header__theme-toggle', '.mndw-header__logout']) {
        const control = target.querySelector(selector);

        expect(control).not.toBeNull();
        expect(isHiddenFromAssistiveTech(control)).toBe(false);
      }
    } finally {
      await unmount(component);
    }
  });

  it('renders logout as a ghost button with an icon and its label', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(createHostServices())});
    const logoutButton = target.querySelector('.mndw-header__logout');

    try {
      await Promise.resolve();
      expect(logoutButton?.getAttribute('variant')).toBe('ghost');
      expect(logoutButton?.querySelector('mndw-icon')?.getAttribute('name')).toBe('log-out');
      expect(logoutButton?.textContent?.trim()).toBe('Log out');
    } finally {
      await unmount(component);
    }
  });
});

describe('Header brand', () => {
  it('shows the logo as one image named mndw, with no text of its own', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(createHostServices())});

    try {
      await Promise.resolve();

      const brand = target.querySelector('.mndw-header__brand');
      const images = brand?.querySelectorAll('[role="img"]') ?? [];

      expect(images).toHaveLength(1);
      expect(images[0]?.getAttribute('aria-label')).toBe('mndw');
      expect(brand?.textContent?.trim()).toBe('');
      expect([...images[0]?.querySelectorAll('svg') ?? []].map((svg) => svg.getAttribute('aria-hidden'))).toEqual([
        'true',
        'true',
      ]);
    } finally {
      await unmount(component);
    }
  });
});

describe('Header logout', () => {
  it('names the button by its label on every width and shows the tooltip only where the label is hidden', () => {
    const viewport = stubMobileViewport(false);
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(createHostServices())});
    const logoutButton = target.querySelector('.mndw-header__logout');

    try {
      flushSync();
      expect(logoutButton?.getAttribute('aria-label')).toBe('Log out');
      expect(hintOf(logoutButton)).toBe('');

      viewport.setMobile(true);
      flushSync();
      expect(logoutButton?.getAttribute('aria-label')).toBe('Log out');
      expect(hintOf(logoutButton)).toBe('Log out');
    } finally {
      void unmount(component);
    }
  });

  it('logs out of the router', async () => {
    const target = document.createElement('div');
    const services = createHostServices();
    const requestLogout = vi.spyOn(services.leaveGuards, 'requestLogout').mockResolvedValue(true);
    const menuFlush = vi.spyOn(services.menu, 'flush');

    document.body.appendChild(target);

    logout.mockClear();

    events.length = 0;

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    target.querySelector('.mndw-header__logout')?.dispatchEvent(new Event('click', {bubbles: true}));
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));

    expect(requestLogout).toHaveBeenCalledTimes(1);
    expect(menuFlush).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['logout-start']);
    void unmount(component);
  });

  it('does not log out when a page guard asks the user to stay', async () => {
    const target = document.createElement('div');
    const services = createHostServices();
    const requestLogout = vi.spyOn(services.leaveGuards, 'requestLogout').mockResolvedValue(false);

    document.body.appendChild(target);
    logout.mockClear();

    events.length = 0;

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    try {
      target.querySelector('.mndw-header__logout')?.dispatchEvent(new Event('click', {bubbles: true}));
      await vi.waitFor(() => expect(requestLogout).toHaveBeenCalledTimes(1));

      expect(logout).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    } finally {
      await unmount(component);
    }
  });
});

describe('Header menu flush on logout', () => {
  it('saves a pending menu edit before logging out', async () => {
    const target = document.createElement('div');
    const services = createHostServices();
    const requestLogout = vi.spyOn(services.leaveGuards, 'requestLogout').mockResolvedValue(true);
    const putMenu = vi.spyOn(services.mgmtClient, 'putMenu').mockImplementation(() => {
      events.push('menu-put');

      return Promise.resolve();
    });

    vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(null);
    await services.menu.load();
    expect(services.menu.edit((layout) => addGroup(layout, 'g-logout', {title: 'Network'}))).toBe(true);

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    target.querySelector('.mndw-header__logout')?.dispatchEvent(new Event('click', {bubbles: true}));
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));

    expect(requestLogout).toHaveBeenCalledTimes(1);
    expect(putMenu).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['menu-put', 'logout-start']);
    services.menu.clear();
    void unmount(component);
  });
});

describe('Header plugin data flush on logout', () => {
  it('sends queued plugin data before logging out', async () => {
    const target = document.createElement('div');
    const services = createHostServices();

    vi.spyOn(services.leaveGuards, 'requestLogout').mockResolvedValue(true);
    vi.spyOn(services.sharedStorage, 'flush').mockImplementation(() => {
      events.push('storage-flush');

      return Promise.resolve();
    });
    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    target.querySelector('.mndw-header__logout')?.dispatchEvent(new Event('click', {bubbles: true}));
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));

    expect(events).toEqual(['storage-flush', 'logout-start']);
    void unmount(component);
  });
});

describe('Header menu flush timeout', () => {
  it('does not wait beyond the cap when the device is unreachable', async () => {
    vi.useFakeTimers();

    const target = document.createElement('div');
    const services = createHostServices();
    const requestLogout = vi.spyOn(services.leaveGuards, 'requestLogout').mockResolvedValue(true);
    const putMenu = vi.spyOn(services.mgmtClient, 'putMenu').mockImplementation(() => new Promise(() => {}));

    vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(null);
    await services.menu.load();
    services.menu.edit((layout) => addGroup(layout, 'g-offline', {title: 'Network'}));
    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(services)});

    try {
      target.querySelector('.mndw-header__logout')?.dispatchEvent(new Event('click', {bubbles: true}));
      await vi.advanceTimersByTimeAsync(0);

      expect(requestLogout).toHaveBeenCalledTimes(1);
      expect(putMenu).toHaveBeenCalledTimes(1);
      expect(logout).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1999);
      expect(logout).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(logout).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['logout-start']);
    } finally {
      services.menu.clear();
      await unmount(component);
    }
  });
});

describe('Header menu toggle', () => {
  it('exposes breakpoint-specific expansion state on the inner button and controls the sidebar', async () => {
    const mobileQuery: {
      matches: boolean;
      listener: ((event: MediaQueryListEvent) => void) | undefined;
      addEventListener: (type: string, listener: (event: MediaQueryListEvent) => void) => void;
      removeEventListener: (type: string, listener: (event: MediaQueryListEvent) => void) => void;
    } = {
      matches: true,
      listener: undefined,
      addEventListener(_type, listener) {
        mobileQuery.listener = listener;
      },
      removeEventListener() {
        mobileQuery.listener = undefined;
      },
    };
    const matchMedia = vi.fn(() => mobileQuery);

    vi.stubGlobal('matchMedia', matchMedia);
    Object.defineProperty(window, 'matchMedia', {configurable: true, value: matchMedia});

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(Header, {target, context: createHostServicesContext(createHostServices())});
    const menu = target.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
      '.mndw-header__menu-toggle',
    );
    // `mndw-button` forwards aria state to the native button inside its shadow root, so the
    // expanded state must be asserted there: the host element has no role for assistive tech.
    const innerButton = (): HTMLButtonElement | null | undefined => menu?.shadowRoot?.querySelector('button');

    const expectExpanded = async (value: string): Promise<void> => {
      await vi.waitFor(() => {
        expect(innerButton()?.getAttribute('aria-expanded')).toBe(value);
      });
    };

    // The cross shows only while the phone's menu is open: it covers the page, and the same button closes it.
    const toggleIconName = (): string | null | undefined => menu?.querySelector('mndw-icon')?.getAttribute('name');

    await menu?.updateComplete;
    await expectExpanded('false');
    expect(toggleIconName()).toBe('menu');
    expect(menu?.getAttribute('aria-controls')).toBe(SIDEBAR_ID);
    expect(menu?.getAttribute('id')).toBe(SIDEBAR_TOGGLE_ID);

    menu?.click();
    expect(appState.mobileSidebarOpen).toBe(true);
    expect(appState.desktopSidebarCollapsed).toBe(false);
    flushSync();
    await expectExpanded('true');
    expect(toggleIconName()).toBe('x');

    mobileQuery.matches = false;

    mobileQuery.listener?.({matches: false} as MediaQueryListEvent);
    flushSync();
    await expectExpanded('true');
    expect(toggleIconName()).toBe('menu');

    menu?.click();
    flushSync();
    expect(appState.mobileSidebarOpen).toBe(true);
    expect(appState.desktopSidebarCollapsed).toBe(true);
    await expectExpanded('false');

    menu?.click();
    flushSync();
    expect(appState.desktopSidebarCollapsed).toBe(false);
    await expectExpanded('true');

    mobileQuery.matches = true;

    mobileQuery.listener?.({matches: true} as MediaQueryListEvent);
    flushSync();
    await expectExpanded('true');

    menu?.click();
    flushSync();
    expect(appState.mobileSidebarOpen).toBe(false);
    await expectExpanded('false');
    expect(toggleIconName()).toBe('menu');

    await unmount(component);
  });
});

describe('Header device name', () => {
  const FULL_NAME = 'Keenetic Giga Home Office Gateway Second Floor Guest Wing';

  function mountWithName(deviceName: string | null, fitsInRow: boolean): {target: HTMLElement; stop: () => void} {
    appState.deviceInfo = deviceName === null ? null : {...FALLBACK_DEVICE_INFO, deviceName};

    // happy-dom does no layout: the sizes stand for a row with room or without it.
    const clientWidth = fitsInRow ? 300 : 120;

    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {configurable: true, get: () => 300});
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {configurable: true, get: () => clientWidth});

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(
      Header,
      {
        target,
        context: createHostServicesContext(createHostServices()),
      },
    );

    flushSync();

    return {
      target,
      stop: () => {
        void unmount(component);

        Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
        Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
      },
    };
  }

  it('shows the name in full, with no hint and no extra tab stop, while it fits', () => {
    const {target, stop} = mountWithName(FULL_NAME, true);
    const name = target.querySelector('.mndw-header__device');

    expect(name?.textContent).toBe(FULL_NAME);
    expect(name?.hasAttribute('tabindex')).toBe(false);
    expect(hintOf(name)).toBe('');

    stop();
  });

  it('lets a cut name be read in full: a hint with the whole name and a focusable name for keyboard and touch', () => {
    const {target, stop} = mountWithName(FULL_NAME, false);
    const name = target.querySelector('.mndw-header__device');

    expect(name?.getAttribute('tabindex')).toBe('0');
    expect(hintOf(name)).toBe(FULL_NAME);

    stop();
  });

  it('shows no name, and leaves no empty tab stop, before the device name is known', () => {
    const {target, stop} = mountWithName(null, false);

    expect(target.querySelector('.mndw-header__device')).toBeNull();
    expect(target.querySelector('.mndw-header__brand')).not.toBeNull();

    stop();
  });
});
