// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {MNDW_TAB_CHANGE_EVENT, defineMndwUi} from '@mndw/ui';
import {flushSync, mount as mountComponent, unmount} from 'svelte';

const {
  downloadDiagnostics,
  clearController,
  getCapability,
  saveController,
  setEnabled,
  selfUpdateStatus,
  setThemePreference,
  getMenu,
  refreshRepository,
  beginSettingsVisit,
} = vi.hoisted(() => ({
  downloadDiagnostics: vi.fn(),
  clearController: vi.fn().mockResolvedValue(undefined),
  getCapability: vi.fn().mockResolvedValue({
    store: {state: 'empty'},
    controller: {support: 'unknown', auth: 'unknown', enabled: false},
    extenders: [],
    stale: false,
  }),
  saveController: vi.fn(),
  setEnabled: vi.fn().mockResolvedValue(undefined),
  selfUpdateStatus: vi.fn().mockResolvedValue({state: 'idle', version: 'dev'}),
  setThemePreference: vi.fn(),
  getMenu: vi.fn().mockResolvedValue(null),
  refreshRepository: vi.fn().mockResolvedValue({}),
  beginSettingsVisit: vi.fn(),
}));

vi.mock('./repository-check.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./repository-check.js')>(),
  beginSettingsVisit,
}));

vi.mock('../../services/mgmt-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/mgmt-client.js')>(),
  createMgmtClient: () => ({
    listPlugins: vi.fn().mockResolvedValue([]),
    listPluginsWithRefused: vi.fn().mockResolvedValue({plugins: [], refused: []}),
    getRuntime: vi.fn().mockResolvedValue({
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 4,
      maxSupervisedServices: 8,
      currentExec: 0,
      reservedServices: 0,
      supportedServiceProtocols: [1],
      maxUploadBytes: 10 * 1024 * 1024,
      opkgTimeoutMs: 180_000,
    }),
    uploadPlugin: vi.fn(),
    approvePlugin: vi.fn(),
    enablePlugin: vi.fn(),
    disablePlugin: vi.fn(),
    setPluginCapability: vi.fn(),
    denyPlugin: vi.fn(),
    getDeletePackages: vi.fn().mockResolvedValue([]),
    deletePlugin: vi.fn(),
    getTelemetry: vi.fn().mockResolvedValue({enabled: false}),
    getMenu,
    refreshRepository,
    getRepositoryCatalog: vi.fn().mockRejectedValue(new Error('no catalog in this test')),
  }),
}));
vi.mock('../../services/theme.service.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/theme.service.js')>();

  return {
    ...original,
    createThemeService: (deps: Parameters<typeof original.createThemeService>[0]) => {
      const service = original.createThemeService(deps);

      return {...service, setThemePreference: (preference: Parameters<typeof service.setThemePreference>[0]) => {
        setThemePreference(preference);
        service.setThemePreference(preference);
      }};
    },
  };
});
vi.mock('../../services/telemetry-gathering.service.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/telemetry-gathering.service.js')>();

  return {
    ...original,
    createTelemetryGatheringService: () => {
      return {
        get: () => null,
        subscribe: (_listener: () => void) => {
          return () => {};
        },
        report: (_enabled: boolean) => {},
      };
    },
  };
});
vi.mock('../../services/palette.service.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/palette.service.js')>();

  return {
    ...original,
    createPaletteService: (deps: Parameters<typeof original.createPaletteService>[0]) => ({
      ...original.createPaletteService(deps),
      refreshPalette: vi.fn().mockResolvedValue(undefined),
      previewOverride: vi.fn(),
      discardPreview: vi.fn(),
      commitOverride: vi.fn().mockResolvedValue(undefined),
      resetToDefault: vi.fn().mockResolvedValue(undefined),
    }),
  };
});
vi.mock('../../services/persistent-rci-session.service.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/persistent-rci-session.service.js')>();

  return {
    ...original,
    createPersistentRciSessionService: () => ({
      getCapability,
      testController: vi.fn(),
      saveController,
      clearController,
      setEnabled,
    }),
  };
});
vi.mock('../../services/diagnostics.service.js', () => ({downloadDiagnostics}));
vi.mock('../../services/self-update-client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/self-update-client.js')>();

  return {
    ...original,
    createSelfUpdateClient: () => ({
      status: selfUpdateStatus,
      check: vi.fn(),
      apply: vi.fn(),
      revert: vi.fn(),
    }),
  };
});

import SettingsPage from './SettingsPage.svelte';
import generalSettingsSource from './GeneralSettings.svelte?raw';
import pageSource from './SettingsPage.svelte?raw';
import paletteManagerSource from './palette-manager/PaletteManager.svelte?raw';
import pluginRowSource from './plugin-manager/PluginRow.svelte?raw';
import {createHostServices} from '../../host-services.js';
import {createHostServicesContext} from '../../host-services-context.js';
import {ToastStore} from '../../services/toast/toast.svelte.js';
import {PersistentRciSessionError} from '../../services/persistent-rci-session.service.js';

// The graph owns its store; the tests keep one here and inject it into each graph they mount.
const toast = new ToastStore();
let activeServices!: ReturnType<typeof createHostServices>;

const mount = (component: typeof SettingsPage, options: {target: HTMLElement}) => {
  const services = {...createHostServices({fetch: vi.fn<typeof globalThis.fetch>()}), toast};

  activeServices = services;

  services.router.create(services.registry);

  return mountComponent(
    component,
    {
      ...options,
      context: createHostServicesContext(services),
    },
  );
};

beforeAll(() => {
  defineMndwUi();
});

describe('SettingsPage', () => {
  afterEach(() => {
    for (const layer of [...activeServices.overlayRuntime.store.layers]) {
      layer.close();
    }

    document.body.innerHTML = '';

    toast.clear();
    setThemePreference.mockClear();
    getCapability.mockReset().mockResolvedValue({
      store: {state: 'empty'},
      controller: {support: 'unknown', auth: 'unknown', enabled: false},
      extenders: [],
      stale: false,
    });
    saveController.mockReset();
    clearController.mockReset().mockResolvedValue(undefined);
    setEnabled.mockReset().mockResolvedValue(undefined);
    downloadDiagnostics.mockReset();
    getMenu.mockClear();
    refreshRepository.mockClear();
    selfUpdateStatus.mockReset().mockResolvedValue({state: 'idle', version: 'dev'});
    globalThis.history.replaceState({}, '', '/settings/general');
  });

  it('renders route-backed tabs and keeps General selected by default', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});
    const tabs = target.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>('mndw-tabs');

    await tabs?.updateComplete;
    await vi.waitFor(() =>
      expect(target.querySelector('mndw-tab#general')?.getAttribute('aria-selected'))
        .toBe('true')
    );

    expect([...target.querySelectorAll('mndw-tab')].map((tab) => tab.id)).toEqual([
      'general',
      'diagnostics',
      'plugins',
      'menu',
      'self-update',
    ]);
    expect([...target.querySelectorAll('mndw-tab-panel')].map((panel) => panel.getAttribute('for'))).toEqual([
      'general',
      'diagnostics',
      'plugins',
      'menu',
      'self-update',
    ]);
    expect(target.querySelector('mndw-tab#diagnostics')?.getAttribute('aria-selected')).toBe('false');
    expect(target.querySelector('mndw-tab#plugins')?.getAttribute('aria-selected')).toBe('false');

    void unmount(component);
  });

  it('navigates to selected child route', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    target.querySelector('mndw-tabs')?.dispatchEvent(
      new CustomEvent(
        MNDW_TAB_CHANGE_EVENT,
        {
          detail: {value: 'diagnostics'},
        },
      ),
    );

    await vi.waitFor(() => expect(activeServices.router.current?.route.pathname).toBe('/settings/diagnostics'));

    void unmount(component);
  });

  it('redirects the settings entry route to General with history replacement', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const services = {...createHostServices({fetch: vi.fn<typeof globalThis.fetch>()}), toast};

    activeServices = services;

    const router = services.router.create(services.registry);

    await router.navigate('/settings', {replace: true});

    const component = mountComponent(
      SettingsPage,
      {
        target,
        context: createHostServicesContext(services),
      },
    );

    await vi.waitFor(() => expect(router.route.pathname).toBe('/settings/general'));

    void unmount(component);
  });

  it('selects tab from child route', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await activeServices.router.current?.navigate('/settings/plugins');

    await vi.waitFor(() =>
      expect(target.querySelector('mndw-tab#plugins')?.getAttribute('aria-selected'))
        .toBe('true')
    );
    expect(target.querySelector('mndw-tab#general')?.getAttribute('aria-selected')).toBe('false');

    void unmount(component);
  });

  it('mounts the menu editor only while its tab is open, and reads the menu when it opens', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    expect(target.querySelector('.menu-settings')).toBeNull();
    expect(getMenu).not.toHaveBeenCalled();

    await activeServices.router.current?.navigate('/settings/menu');

    await vi.waitFor(() => expect(target.querySelector('.menu-settings')).not.toBeNull());
    expect(getMenu).toHaveBeenCalled();

    await activeServices.router.current?.navigate('/settings/general');

    await vi.waitFor(() => expect(target.querySelector('.menu-settings')).toBeNull());

    void unmount(component);
  });

  it('mounts the backend status only while the Diagnostics tab is open, never on the Plugins tab', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(target.querySelector('.mndw-plugin-manager')).not.toBeNull());

    expect(target.querySelector('.mndw-plugin-diagnostics')).toBeNull();

    await activeServices.router.current?.navigate('/settings/plugins');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(target.querySelector('.mndw-plugin-diagnostics')).toBeNull();

    await activeServices.router.current?.navigate('/settings/diagnostics');

    await vi.waitFor(() => expect(target.querySelector('.mndw-plugin-diagnostics')).not.toBeNull());

    await activeServices.router.current?.navigate('/settings/general');

    await vi.waitFor(() => expect(target.querySelector('.mndw-plugin-diagnostics')).toBeNull());

    void unmount(component);
  });

  it('renders plugin manager', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(target.querySelector('.mndw-plugin-manager')).not.toBeNull());

    void unmount(component);
  });

  it('starts a new visit for the check of the mndw update tab each time the settings open', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    beginSettingsVisit.mockClear();

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(beginSettingsVisit).toHaveBeenCalledOnce());

    void unmount(component);
  });

  it('checks the plugin catalog when the Plugins tab is opened, not while another tab is shown', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(refreshRepository).not.toHaveBeenCalled();

    await activeServices.router.current?.navigate('/settings/plugins');

    await vi.waitFor(() => expect(refreshRepository).toHaveBeenCalledOnce());

    void unmount(component);
  });

  it('offers the theme choice, with System, through a labelled field', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});
    const control = target.querySelector<HTMLElement & {value: string}>('#mndw-theme-select');
    const field = target.querySelector<HTMLElement & {label: string; updateComplete: Promise<unknown>}>('mndw-field');

    await field?.updateComplete;

    const label = field?.querySelector<HTMLLabelElement>('label.mndw-field__label');

    expect(control?.tagName.toLowerCase()).toBe('mndw-select');
    expect(field?.contains(control ?? null)).toBe(true);
    expect(field?.label).toBe('Theme');
    expect(label?.textContent?.trim()).toContain('Theme');
    expect([...(control?.querySelectorAll('mndw-option') ?? [])].map((option) => option.getAttribute('value')))
      .toEqual(['system', 'light', 'dark']);
    expect(control?.value).toBe('system');

    void unmount(component);
  });

  it('leaves General Settings field layout to shared CSS', () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    expect(generalSettingsSource).toMatch(/\.mndw-general-settings mndw-field\s*\{\s*margin:\s*0\.75rem 0;/u);
    expect(generalSettingsSource).not.toMatch(
      /\.mndw-general-settings mndw-field\s*\{[^}]*\b(?:display|flex-direction|gap):/u,
    );

    void unmount(component);
  });

  // jsdom computes no layout, so the phone rules are checked in the stylesheet text, as the field spacing above is.
  it('keeps Settings content on a phone screen: tight panels, wrapping notices, no row-header wrapping', () => {
    const phone = /@media \(max-width: 720px\)\s*\{([\s\S]*?)\n\}/u;

    expect(pageSource.match(phone)?.[1]).toMatch(/\.mndw-settings mndw-tab-panel\s*\{\s*padding-inline:\s*0;/u);
    expect(pluginRowSource).not.toMatch(/@media \(max-width: 720px\)/u);
    expect(pluginRowSource).toMatch(/\.mndw-installed__notes\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/u);
    expect(pluginRowSource).toMatch(/\.mndw-installed__status\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    // The lines under the name start at the row's edge on a phone too: the update text takes what is left beside its
    // button and wraps.
    expect(pluginRowSource).toMatch(/\.mndw-installed__update-texts\s*\{[^}]*min-width:\s*0;[^}]*overflow-wrap:/u);

    for (const source of [generalSettingsSource, paletteManagerSource]) {
      expect(source).toMatch(/__notice\s*\{\s*display:\s*flex;\s*flex-wrap:\s*wrap;/u);
      expect(source).toContain('mndw-alert mndw-alert--danger');
    }
  });

  it('shows a running update as a plain "Updating…": no fill and no border, also under the pointer', () => {
    expect(pluginRowSource).toMatch(
      /\.mndw-installed__update--running::part\(button\),\s*\.mndw-installed__update--running::part\(button\):hover\s*\{[^}]*border-color:\s*transparent;[^}]*background:\s*transparent;/u,
    );
  });

  it('centers a plugin name by its letters, so it stands level with the switch and the button', () => {
    expect(pluginRowSource).toMatch(/\.mndw-installed__identity\s*\{[^}]*text-box:\s*trim-both ex alphabetic;/u);
  });

  it('stores the chosen theme from the select change event', () => {
    const target = document.createElement('div');

    document.body.appendChild(target);
    localStorage.removeItem('mndw:theme');

    const component = mount(SettingsPage, {target});
    const control = target.querySelector<HTMLElement & {value: string}>('#mndw-theme-select');

    expect(setThemePreference).not.toHaveBeenCalled();

    if (control === null) {
      throw new Error('theme select not rendered');
    }

    control.value = 'light';

    control.dispatchEvent(new Event('change', {bubbles: true}));

    expect(setThemePreference).toHaveBeenCalledExactlyOnceWith('light');
    expect(activeServices.theme.getThemePreference()).toBe('light');
    expect(localStorage.getItem('mndw:theme')).toBe('light');

    void unmount(component);
    localStorage.removeItem('mndw:theme');
  });

  it('shows the theme choice made elsewhere, such as the header button', () => {
    const target = document.createElement('div');

    document.body.appendChild(target);
    localStorage.removeItem('mndw:theme');

    const component = mount(SettingsPage, {target});
    const control = target.querySelector<HTMLElement & {value: string}>('#mndw-theme-select');

    flushSync();
    expect(control?.value).toBe('system');

    activeServices.theme.setThemePreference('dark');
    flushSync();
    expect(control?.value).toBe('dark');

    void unmount(component);
    localStorage.removeItem('mndw:theme');
  });

  it('renders the palette manager between Appearance and Device', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() =>
      expect(target.querySelector('section[aria-label="Background device access"]')).not.toBeNull()
    );

    const headings = [...target.querySelectorAll('h2')].map((heading) => heading.textContent?.trim());

    expect(target.querySelectorAll('h1')).toHaveLength(1);
    expect(target.querySelector('.mndw-page-frame__header h1')?.textContent).toBe('Settings');
    expect(headings.slice(0, 3)).toEqual(['Interface', 'Palette', 'Device']);
    expect(target.querySelector('.mndw-palette-manager')).not.toBeNull();
    expect(target.querySelector('.mndw-plugin-manager')).not.toBeNull();

    void unmount(component);
  });

  it('renders single switch without token field in tokenless mode', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'none', enabled: true},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() =>
      expect(target.querySelector('section[aria-label="Background device access"]')).not.toBeNull()
    );
    await vi.waitFor(() => expect(target.textContent).toContain('Controller and extender access'));

    const control = target.querySelector<HTMLElement & {checked: boolean}>('#mndw-persistent-rci-enabled');

    expect(control?.checked).toBe(true);
    expect(target.querySelector('#mndw-controller-token')).toBeNull();
    expect(target.textContent).toContain('Controller and extender access');

    void unmount(component);
  });

  it('enables tokenless session via setEnabled and refreshes capability', async () => {
    const disabledCapability = {
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'none', enabled: false},
      extenders: [],
      stale: false,
    };

    getCapability.mockResolvedValueOnce(disabledCapability).mockResolvedValueOnce({
      ...disabledCapability,
      controller: {...disabledCapability.controller, enabled: true},
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    const control = await vi.waitFor(() => {
      const value = target.querySelector<HTMLElement & {checked: boolean}>('#mndw-persistent-rci-enabled');

      if (value === null) {
        throw new Error('tokenless switch not rendered');
      }

      return value;
    });

    control.checked = true;

    control.dispatchEvent(new Event('change', {bubbles: true}));

    await vi.waitFor(() => expect(setEnabled).toHaveBeenCalledWith(true));
    await vi.waitFor(() => expect(getCapability).toHaveBeenCalledTimes(2));

    void unmount(component);
  });

  it('reverts tokenless switch when enabling fails', async () => {
    const disabledCapability = {
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'none', enabled: false},
      extenders: [],
      stale: false,
    };

    getCapability.mockResolvedValueOnce(disabledCapability).mockResolvedValueOnce(disabledCapability);
    setEnabled.mockRejectedValueOnce(new PersistentRciSessionError('RCI_DEVICE_UNREACHABLE', 502));

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    const control = await vi.waitFor(() => {
      const value = target.querySelector<HTMLElement & {checked: boolean}>('#mndw-persistent-rci-enabled');

      if (value === null) {
        throw new Error('tokenless switch not rendered');
      }

      return value;
    });

    control.checked = true;

    control.dispatchEvent(new Event('change', {bubbles: true}));

    await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Device unreachable'));
    await vi.waitFor(() => {
      const current = target.querySelector<HTMLElement & {checked: boolean}>('#mndw-persistent-rci-enabled');

      expect(current?.checked).toBe(false);
    });

    void unmount(component);
  });

  it('shows the operation error when capability refresh also fails', async () => {
    const disabledCapability = {
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'none', enabled: false},
      extenders: [],
      stale: false,
    };

    getCapability.mockResolvedValueOnce(disabledCapability).mockRejectedValueOnce(new Error('refresh failed'));
    setEnabled.mockRejectedValueOnce(new PersistentRciSessionError('RCI_DEVICE_UNREACHABLE', 502));

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    const control = await vi.waitFor(() => {
      const value = target.querySelector<HTMLElement & {checked: boolean}>('#mndw-persistent-rci-enabled');

      if (value === null) {
        throw new Error('tokenless switch not rendered');
      }

      return value;
    });

    control.checked = true;

    control.dispatchEvent(new Event('change', {bubbles: true}));

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Background device access state unavailable');
      expect(toast.toasts[0]?.message).toBe('Device unreachable');
    });

    void unmount(component);
  });

  it('shows needs-token banner and token field in token mode', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'needs-token', auth: 'token', enabled: true},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() =>
      expect(target.textContent).toContain('Firmware now requires a controller token for background device access.')
    );
    expect(target.querySelector('#mndw-controller-token')).not.toBeNull();

    void unmount(component);
  });

  it('shows state unavailable when auth mode is unknown', async () => {
    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(target.textContent).toContain('Background device access state unavailable'));
    expect(target.querySelector('#mndw-persistent-rci-enabled')).toBeNull();

    void unmount(component);
  });

  it('shows state unavailable when capability request fails', async () => {
    getCapability.mockRejectedValueOnce(new Error('ignored detail'));

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(target.textContent).toContain('Background device access state unavailable'));
    expect(target.querySelector('#mndw-persistent-rci-enabled')).toBeNull();

    void unmount(component);
  });

  it('shows telemetry section when background device access is enabled', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'none', enabled: true},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => {
      expect(target.querySelector<HTMLElement & {disabled: boolean}>('#mndw-telemetry-enabled')?.disabled).toBe(false);
    });

    void unmount(component);
  });

  it('shows a placeholder instead of the saved controller token', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'unknown', auth: 'token', enabled: false},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(target.querySelector('#mndw-persistent-rci-enabled')).not.toBeNull());

    const tokenless = target.querySelector<HTMLElement & {checked: boolean}>('#mndw-persistent-rci-enabled');

    if (tokenless === null) {
      throw new Error('tokenless switch not rendered');
    }

    tokenless.checked = true;

    tokenless.dispatchEvent(new Event('change', {bubbles: true}));
    await vi.waitFor(() => expect(target.querySelector('#mndw-controller-token')).not.toBeNull());

    const tokenInput = target.querySelector<HTMLElement & {value: string}>('#mndw-controller-token');

    if (tokenInput === null) {
      throw new Error('controller token input not rendered');
    }

    tokenInput.value = 'secret';

    tokenInput.dispatchEvent(new Event('input', {bubbles: true}));
    saveController.mockResolvedValueOnce({result: 'valid'});
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'token', enabled: true},
      extenders: [],
      stale: false,
    });
    target.querySelector('mndw-button[variant="primary"]')?.dispatchEvent(new Event('click', {bubbles: true}));

    await vi.waitFor(() => expect(saveController).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(target.querySelector('#mndw-controller-token')?.getAttribute('placeholder')).toBe('Token is set')
    );

    void unmount(component);
  });

  it('requires confirmation before clearing controller access', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'token', enabled: true},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    const clearButton = await vi.waitFor(() => {
      const value = [...target.querySelectorAll('mndw-button')]
        .find((button) => button.textContent?.trim() === 'Clear controller access');

      if (value === undefined) {
        throw new Error('clear controller button not rendered');
      }

      return value;
    });

    clearButton.click();

    await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
    expect(activeServices.overlayRuntime.store.layers[0]?.shell?.description)
      .toBe('Persistent RCI sessions will stop until you save a controller token again.');
    expect(clearController).not.toHaveBeenCalled();

    activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[1]?.click();

    await vi.waitFor(() => expect(clearController).toHaveBeenCalledOnce());

    void unmount(component);
  });

  it('does not clear controller access when confirmation is canceled', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'supported', auth: 'token', enabled: true},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    const clearButton = await vi.waitFor(() => {
      const value = [...target.querySelectorAll('mndw-button')]
        .find((button) => button.textContent?.trim() === 'Clear controller access');

      if (value === undefined) {
        throw new Error('clear controller button not rendered');
      }

      return value;
    });

    clearButton.click();
    await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(1));
    activeServices.overlayRuntime.store.layers[0]?.contentElement.querySelectorAll('mndw-button')[0]?.click();

    await vi.waitFor(() => expect(activeServices.overlayRuntime.store.layers).toHaveLength(0));
    expect(clearController).not.toHaveBeenCalled();

    void unmount(component);
  });

  it('shows diagnostics regardless of persistent-session capability', async () => {
    getCapability.mockResolvedValueOnce({
      store: {state: 'empty'},
      controller: {support: 'unknown', auth: 'unknown', enabled: false},
      extenders: [],
      stale: false,
    });

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});

    await vi.waitFor(() => expect(target.querySelector('section[aria-label="Diagnostics"]')).not.toBeNull());
    expect(target.querySelector('section[aria-label="Diagnostics"]')).not.toBeNull();
    expect(target.querySelector('section[aria-label="Diagnostics"]')?.textContent).toContain('Download diagnostics');

    void unmount(component);
  });

  it('disables diagnostics while downloading and reports stable failure text', async () => {
    let resolveDownload: (() => void) | undefined;

    downloadDiagnostics.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveDownload = resolve;
      }),
    );

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(SettingsPage, {target});
    const button = await vi.waitFor(() => {
      const value = target.querySelector<HTMLElement>('section[aria-label="Diagnostics"] mndw-button');

      if (value === null) {
        throw new Error('diagnostics button not rendered');
      }

      return value;
    });

    button.dispatchEvent(new Event('click', {bubbles: true}));
    await vi.waitFor(() => expect(button.hasAttribute('disabled')).toBe(true));
    resolveDownload?.();
    await vi.waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));

    downloadDiagnostics.mockRejectedValueOnce(new Error('DO_NOT_EXPORT'));
    button.dispatchEvent(new Event('click', {bubbles: true}));
    await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Diagnostics download failed'));
    expect(target.textContent).not.toContain('DO_NOT_EXPORT');

    void unmount(component);
  });
});
