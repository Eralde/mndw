// @vitest-environment happy-dom
import {type MndwAccordionItem, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {type HostServices, createHostServices} from '../../host-services.js';
import {createHostServicesContext} from '../../host-services-context.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import type {MgmtClient} from '../../services/mgmt-client.js';
import {ToastStore} from '../../services/toast/toast.svelte.js';
import {createTestLocaleController} from '../../testing/test-locale.js';
import {
  type ControllerTestResult,
  type PersistentRciCapability,
  PersistentRciSessionError,
} from '../../services/persistent-rci-session.service.js';
import GeneralSettings from './GeneralSettings.svelte';

const confirmHost = vi.hoisted(() =>
  vi.fn<(overlay: unknown, options: {title: string; message: string; danger?: boolean}) => Promise<boolean>>()
);

vi.mock('../../services/overlay/host-overlay.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/overlay/host-overlay.js')>(),
  confirmHost,
}));

const {services: localeServices, setLocale} = createTestLocaleController();

const getCapability = vi.fn<() => Promise<PersistentRciCapability>>();
const testController = vi.fn<(token: string) => Promise<ControllerTestResult>>();
const recheckController = vi.fn<() => Promise<ControllerTestResult>>();
const getTelemetry = vi.fn<() => Promise<{enabled: boolean}>>();
const setTelemetry = vi.fn<(enabled: boolean) => Promise<void>>();
const getHistoryStorage = vi.fn<MgmtClient['getHistoryStorage']>();
const reportTelemetryGathering = vi.fn<(enabled: boolean) => void>();
const telemetryGatheringListeners = new Set<() => void>();
let telemetryGatheringEnabled: boolean | null = null;
const getTelemetryGathering = vi.fn((): {enabled: boolean} | null => {
  return telemetryGatheringEnabled === null ? null : {enabled: telemetryGatheringEnabled};
});
const subscribeTelemetryGathering = vi.fn((listener: () => void): () => void => {
  telemetryGatheringListeners.add(listener);

  return (): void => {
    telemetryGatheringListeners.delete(listener);
  };
});
const refreshPalette = vi.fn<() => Promise<void>>();
const forgetRememberedLinks = vi.fn<() => Promise<void>>();

const disabledCapability: PersistentRciCapability = {
  store: {state: 'empty'},
  controller: {support: 'supported', auth: 'none', enabled: false},
  extenders: [],
  stale: false,
};

const enabledCapability: PersistentRciCapability = {
  ...disabledCapability,
  controller: {...disabledCapability.controller, enabled: true},
};

// The graph owns its store; the tests keep one here and inject it into the graph they mount.
const toast = new ToastStore();

let target: HTMLDivElement;
let component: ReturnType<typeof mount> | undefined;

const onCapabilityStateChange = vi.fn<
  (state: {visible: boolean; available: boolean; controllerSupport?: string}) => void
>();

function createServices(): HostServices {
  const services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});

  vi.spyOn(services.persistentRci, 'getCapability').mockImplementation(getCapability);
  vi.spyOn(services.persistentRci, 'testController').mockImplementation(testController);
  vi.spyOn(services.persistentRci, 'recheckController').mockImplementation(recheckController);
  vi.spyOn(services.clients, 'forgetRememberedLinks').mockImplementation(forgetRememberedLinks);

  return {
    ...services,
    locale: localeServices.locale,
    mgmtClient: {...services.mgmtClient, getTelemetry, setTelemetry, getHistoryStorage},
    telemetryGathering: {
      ...services.telemetryGathering,
      get: getTelemetryGathering,
      subscribe: subscribeTelemetryGathering,
      report: reportTelemetryGathering,
    },
    palette: {...services.palette, refreshPalette},
    persistentRci: services.persistentRci,
    toast,
  };
}

function render(): void {
  target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(
    GeneralSettings,
    {
      target,
      props: {onCapabilityStateChange},
      context: createHostServicesContext(createServices()),
    },
  );

  flushSync();
}

function telemetrySwitch(): HTMLElement & {checked: boolean; disabled: boolean} {
  const control = target.querySelector<HTMLElement & {checked: boolean; disabled: boolean}>(
    '#mndw-telemetry-enabled',
  );

  if (control === null) {
    throw new Error('telemetry switch not rendered');
  }

  return control;
}

function changeTelemetry(enabled: boolean): void {
  const control = telemetrySwitch();

  control.checked = enabled;

  control.dispatchEvent(new Event('change', {bubbles: true}));
  flushSync();
}

function publishTelemetryGathering(enabled: boolean): void {
  telemetryGatheringEnabled = enabled;

  for (const listener of telemetryGatheringListeners) {
    listener();
  }

  flushSync();
}

beforeAll(() => {
  defineMndwUi();
});

beforeEach(() => {
  toast.clear();
  getCapability.mockReset().mockResolvedValue(disabledCapability);
  testController.mockReset();
  recheckController.mockReset();
  onCapabilityStateChange.mockReset();
  getTelemetry.mockReset().mockResolvedValue({enabled: false});
  setTelemetry.mockReset().mockResolvedValue(undefined);
  getHistoryStorage.mockReset().mockResolvedValue({limitBytes: 16 * 1024 * 1024, usedBytes: 0, down: false, full: false,
    plugins: []});
  reportTelemetryGathering.mockReset();
  telemetryGatheringListeners.clear();

  telemetryGatheringEnabled = null;

  getTelemetryGathering.mockReset().mockImplementation(() => {
    return telemetryGatheringEnabled === null ? null : {enabled: telemetryGatheringEnabled};
  });
  subscribeTelemetryGathering.mockClear();
  refreshPalette.mockReset().mockResolvedValue(undefined);
  forgetRememberedLinks.mockReset().mockResolvedValue(undefined);
  confirmHost.mockReset().mockResolvedValue(true);
});

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);

    component = undefined;
  }

  document.body.innerHTML = '';

  toast.clear();
  await setLocale('en');
});

describe('GeneralSettings telemetry section', () => {
  it('keeps telemetry visible and disabled until background device access is enabled', async () => {
    let resolveCapability: (capability: PersistentRciCapability) => void = () => {};

    getCapability.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCapability = resolve;
      }),
    );

    render();

    const routerAccessSection = target.querySelector<HTMLElement>(
      '#mndw-background-router-access',
    );
    const telemetrySection = target.querySelector<HTMLElement>('#mndw-telemetry');
    const loading = routerAccessSection?.querySelector('mndw-spinner');

    expect(routerAccessSection).not.toBeNull();
    await loading?.updateComplete;
    expect(loading?.label).toContain('Loading background device access…');
    expect(telemetrySection).not.toBeNull();

    resolveCapability(disabledCapability);
    await vi.waitFor(() => expect(telemetrySwitch().disabled).toBe(true));
    expect(telemetrySection?.textContent).toContain(
      'A background device access session is needed for telemetry.',
    );

    const scrollIntoView = vi.fn();

    if (routerAccessSection) {
      Object.defineProperty(routerAccessSection, 'scrollIntoView', {value: scrollIntoView});
    }

    target.querySelector<HTMLAnchorElement>('#mndw-telemetry a')?.click();

    expect(target.querySelector<HTMLAnchorElement>('#mndw-telemetry a')?.classList.contains('mndw-link')).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(routerAccessSection);
  });

  it('shows the history storage under telemetry, and says history needs telemetry once telemetry is known to be off', async () => {
    getTelemetry.mockResolvedValue({enabled: false});

    render();

    const telemetrySection = target.querySelector<HTMLElement>('#mndw-telemetry');

    await vi.waitFor(() => expect(telemetrySection?.textContent).toContain('History needs background telemetry.'));
    await vi.waitFor(() => expect(telemetrySection?.querySelector('mndw-select')).not.toBeNull());
  });

  it('knows the telemetry choice once it is saved, also when the first read failed', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);
    getTelemetry.mockRejectedValueOnce(new Error('unreachable'));

    render();

    await vi.waitFor(() => expect(target.textContent).toContain(hostT('settings.telemetry-error')));
    changeTelemetry(true);
    await vi.waitFor(() => expect(setTelemetry).toHaveBeenCalledWith(true));
    changeTelemetry(false);
    await vi.waitFor(() => expect(setTelemetry).toHaveBeenCalledWith(false));
    await vi.waitFor(() => expect(target.textContent).toContain('History needs background telemetry.'));
  });

  it('puts language in Interface and keeps Device to device facts', () => {
    render();

    const sections = [...target.querySelectorAll('section')];
    const interfaceSection = sections.find((section) => section.querySelector('h2')?.textContent === 'Interface');
    const deviceSection = sections.find((section) => section.querySelector('h2')?.textContent === 'Device');

    expect(interfaceSection?.querySelector('mndw-select')).not.toBeNull();
    expect(deviceSection?.querySelector('mndw-select')).toBeNull();
  });

  it('updates an already-mounted heading through its injected locale translator', async () => {
    render();

    const deviceHeading = [...target.querySelectorAll('h2')]
      .find((heading) => heading.textContent === localeServices.locale.hostT('settings.device'));

    expect(deviceHeading?.textContent).toBe('Device');

    await setLocale('ru');

    await vi.waitFor(() => expect(deviceHeading?.textContent).toBe('Устройство'));
  });

  it('shows extender count and access problems in a collapsed summary', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      extenders: [
        {identity: 'live', name: 'Live extender', eligible: true, state: 'live'},
        {identity: 'blocked', name: 'Blocked extender', eligible: false, reason: 'no-auth-token'},
      ],
    });

    render();

    await vi.waitFor(() =>
      expect(target.querySelector('.persistent-rci-extenders mndw-accordion-item')).not.toBeNull()
    );

    const item = target.querySelector<MndwAccordionItem>('.persistent-rci-extenders mndw-accordion-item');

    await item?.updateComplete;

    const title = (): string => item?.querySelector('[slot="title"]')?.textContent ?? '';

    expect(item?.open).toBe(false);
    expect(item?.headingLevel).toBe(3);
    expect(item?.shadowRoot?.querySelector('[part="heading"]')?.getAttribute('aria-level')).toBe('3');
    expect(title()).toContain('Extenders (2)');
    expect(title()).toContain('1 without access');
    expect(item?.textContent).toContain('Blocked extender');

    await setLocale('ru');
    await vi.waitFor(() => expect(title()).toContain('Ретрансляторы (2)'));
    expect(title()).toContain('без доступа: 1');
  });

  it('replaces the extender list with one line naming what a non-controller device lacks', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      device: {mode: 'other', active: 'extender', selected: 'extender', mwsComponent: 'missing'},
    });

    render();

    await vi.waitFor(() => expect(target.querySelector('.persistent-rci-no-extenders')).not.toBeNull());

    const line = (): string => target.querySelector('.persistent-rci-no-extenders')?.textContent?.trim() ?? '';

    expect(line()).toBe(
      'No extenders to list: this device is in extender mode, not router mode; this firmware has no MWS component',
    );
    expect(target.querySelector('.persistent-rci-extenders')).toBeNull();
    // The session itself stays available on such a device.
    expect(target.querySelector('#mndw-persistent-rci-enabled')).not.toBeNull();

    await setLocale('ru');
    await vi.waitFor(() =>
      expect(line()).toBe(
        'Список ретрансляторов недоступен: устройство работает в режиме «ретранслятор», а не в режиме роутера; '
          + 'в прошивке нет компонента MWS',
      )
    );
  });

  it('names a known device mode in the interface language', async () => {
    getCapability.mockResolvedValueOnce({...enabledCapability,
      device: {mode: 'other', active: 'ap', mwsComponent: 'present'}});

    render();

    const line = (): string => target.querySelector('.persistent-rci-no-extenders')?.textContent?.trim() ?? '';

    await vi.waitFor(() =>
      expect(line()).toBe('No extenders to list: this device is in access point mode, not router mode')
    );

    await setLocale('ru');
    await vi.waitFor(() => expect(line()).toContain('в режиме «точка доступа»'));
  });

  it('keeps a device mode it does not know as the device names it', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      device: {mode: 'other', active: 'bridge', mwsComponent: 'present'},
    });

    render();

    await vi.waitFor(() =>
      expect(target.querySelector('.persistent-rci-no-extenders')?.textContent?.trim()).toBe(
        'No extenders to list: this device is in bridge mode, not router mode',
      )
    );
  });

  it('says the device mode is not known yet instead of listing extenders', async () => {
    getCapability.mockResolvedValueOnce({...enabledCapability, device: {mode: 'unknown', mwsComponent: 'unknown'}});

    render();

    await vi.waitFor(() =>
      expect(target.querySelector('.persistent-rci-no-extenders')?.textContent?.trim()).toBe(
        'No extenders to list: device mode not known yet',
      )
    );
    expect(target.querySelector('.persistent-rci-extenders')).toBeNull();
  });

  it('keeps the extender list on a router with the MWS component', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      device: {mode: 'router', active: 'router', selected: 'router', mwsComponent: 'present'},
    });

    render();

    await vi.waitFor(() =>
      expect(target.querySelector('.persistent-rci-extenders mndw-accordion-item')).not.toBeNull()
    );
    expect(target.querySelector('.persistent-rci-no-extenders')).toBeNull();
  });

  it('counts eligible extenders still establishing access in the collapsed summary', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      extenders: [
        {identity: 'pending', name: 'Pending extender', eligible: true, state: 'establishing'},
        {identity: 'coming-online', name: 'Coming online', eligible: true},
      ],
    });

    render();

    await vi.waitFor(() =>
      expect(target.querySelector('.persistent-rci-extenders mndw-accordion-item')).not.toBeNull()
    );

    const item = target.querySelector<MndwAccordionItem>('.persistent-rci-extenders mndw-accordion-item');

    await item?.updateComplete;

    const title = item?.querySelector('[slot="title"]')?.textContent ?? '';

    expect(item?.open).toBe(false);
    expect(title).toContain('Extenders (2)');
    expect(title).toContain('2 without access');
  });

  it('reflects the telemetry state returned by the management client', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);
    getTelemetry.mockResolvedValueOnce({enabled: true});

    render();

    await vi.waitFor(() => expect(telemetrySwitch().checked).toBe(true));
    expect(getTelemetry).toHaveBeenCalledTimes(1);
  });

  it('sends the requested telemetry state to the management client', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);

    render();

    await vi.waitFor(() => expect(telemetrySwitch().checked).toBe(false));
    changeTelemetry(true);

    await vi.waitFor(() => expect(setTelemetry).toHaveBeenCalledWith(true));
    await vi.waitFor(() => expect(reportTelemetryGathering).toHaveBeenCalledWith(true));
  });

  it('restores the switch and shows a toast when saving telemetry fails', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);
    setTelemetry.mockRejectedValueOnce(new Error('private failure detail'));

    render();

    await vi.waitFor(() => expect(telemetrySwitch().checked).toBe(false));
    changeTelemetry(true);
    await vi.waitFor(() => expect(setTelemetry).toHaveBeenCalledWith(true));

    await vi.waitFor(() => {
      expect(toast.toasts[0]).toMatchObject({
        variant: 'error',
        message: 'Could not update background telemetry.',
      });
      expect(telemetrySwitch().checked).toBe(false);
    });
    expect(target.querySelector('.mndw-alert[role="alert"]')).toBeNull();
    expect(target.textContent).not.toContain('private failure detail');
    expect(reportTelemetryGathering).not.toHaveBeenCalled();
  });

  it('offers Retry when the initial telemetry load fails', async () => {
    getTelemetry.mockRejectedValueOnce(new Error('private failure detail'))
      .mockResolvedValueOnce({enabled: true});

    render();

    await vi.waitFor(() => expect(target.textContent).toContain(hostT('settings.telemetry-error')));

    const alert = [...target.querySelectorAll('[role="alert"]')].find((node) => {
      return node.textContent?.includes(hostT('settings.telemetry-error'));
    });
    const retry = [...(alert?.querySelectorAll('mndw-button') ?? [])].find((button) => {
      return button.textContent?.trim() === 'Retry';
    });

    expect(retry).toBeDefined();
    retry?.click();
    await vi.waitFor(() => expect(getTelemetry).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(telemetrySwitch().checked).toBe(true));
    expect(target.querySelector('.mndw-alert[role="alert"]')).toBeNull();
  });

  it('offers Retry when background device access cannot be loaded', async () => {
    getCapability.mockRejectedValueOnce(new Error('private failure detail'))
      .mockResolvedValueOnce(disabledCapability);

    render();

    await vi.waitFor(() => expect(target.textContent).toContain(hostT('settings.persistent-state-unavailable')));

    const alert = [...target.querySelectorAll('[role="alert"]')].find((node) => {
      return node.textContent?.includes(hostT('settings.persistent-state-unavailable'));
    });
    const retry = [...(alert?.querySelectorAll('mndw-button') ?? [])].find((button) => {
      return button.textContent?.trim() === 'Retry';
    });

    expect(retry).toBeDefined();
    retry?.click();
    await vi.waitFor(() => expect(getCapability).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(target.querySelector('.mndw-alert[role="alert"]')).toBeNull());
  });
});

describe('GeneralSettings telemetry initial state', () => {
  it('uses the fresh management state instead of cached gathering state', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);
    getTelemetry.mockResolvedValueOnce({enabled: false});

    telemetryGatheringEnabled = true;

    render();

    await vi.waitFor(() => expect(telemetrySwitch().disabled).toBe(false));
    expect(telemetrySwitch().checked).toBe(false);
  });

  it('subscribes to gathering updates when telemetry starts off', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);
    getTelemetry.mockResolvedValueOnce({enabled: false});

    render();

    await vi.waitFor(() => expect(subscribeTelemetryGathering).toHaveBeenCalledOnce());
  });
});

describe('GeneralSettings telemetry gathering updates', () => {
  it('reflects gathering changes published by the daemon', async () => {
    getCapability.mockResolvedValueOnce(enabledCapability);
    getTelemetry.mockResolvedValueOnce({enabled: true});

    render();

    await vi.waitFor(() => expect(telemetrySwitch().checked).toBe(true));
    expect(subscribeTelemetryGathering).toHaveBeenCalledOnce();

    publishTelemetryGathering(false);

    expect(telemetrySwitch().checked).toBe(false);
  });
});

describe('GeneralSettings controller-token placeholder', () => {
  it('links the localized token setup hint to the token input', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      controller: {support: 'needs-token', auth: 'token', enabled: true},
    });
    await setLocale('en');

    render();

    await vi.waitFor(() => {
      expect(target.querySelector('#mndw-controller-token')).not.toBeNull();
    });

    const tokenInput = target.querySelector('#mndw-controller-token');
    const hintId = tokenInput?.getAttribute('aria-describedby');

    expect(tokenInput?.getAttribute('type')).toBe('password');
    expect(tokenInput?.getAttribute('name')).toBe('controller-token');
    expect(tokenInput?.getAttribute('autocomplete')).toBe('one-time-code');
    expect(hintId).toBe('mndw-controller-token-hint');
    expect(target.querySelector(`#${hintId}`)?.textContent?.trim()).toBe(
      'Create a token in the device\'s web interface on the Users & Access page, or in the device\'s command line.',
    );

    await setLocale('ru');
    flushSync();

    expect(target.querySelector(`#${hintId}`)?.textContent?.trim()).toBe(
      'Токен создаётся в веб-интерфейсе устройства на странице «Пользователи и доступ» или в командной строке устройства.',
    );
  });

  it('localizes the configured-token placeholder', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      controller: {support: 'supported', auth: 'token', enabled: true},
    });
    await setLocale('en');

    render();

    await vi.waitFor(() => {
      expect(target.querySelector('#mndw-controller-token')).not.toBeNull();
    });

    const tokenInput = target.querySelector('#mndw-controller-token');

    expect(tokenInput?.getAttribute('placeholder')).toBe('Token is set');

    await setLocale('ru');
    flushSync();

    expect(target.firstElementChild?.getAttribute('data-locale')).toBe('ru');
    await vi.waitFor(() => {
      expect(target.querySelector('#mndw-controller-token')?.getAttribute('placeholder')).toBe('Токен задан');
    });
  });

  it('keeps the placeholder empty when no controller token is configured', async () => {
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      controller: {support: 'needs-token', auth: 'token', enabled: true},
    });

    render();

    await vi.waitFor(() => {
      expect(target.querySelector('#mndw-controller-token')).not.toBeNull();
    });

    expect(target.querySelector('#mndw-controller-token')?.getAttribute('placeholder')).toBe('');
  });
});

const invalidCapability: PersistentRciCapability = {
  ...enabledCapability,
  controller: {support: 'invalid', auth: 'token', enabled: true},
};

function recheckButton(): HTMLElement | undefined {
  return [...target.querySelectorAll<HTMLElement>('mndw-button')].find((button) =>
    button.textContent?.trim() === 'Re-check saved token'
  );
}

describe('GeneralSettings capability state for the plugin list', () => {
  it.each(
    [
      ['invalid', {support: 'invalid', auth: 'token', enabled: true}, {visible: true, available: false}],
      ['needs-token', {support: 'needs-token', auth: 'token', enabled: true}, {visible: true, available: false}],
      ['supported', {support: 'supported', auth: 'token', enabled: true}, {visible: true, available: true}],
    ] as const,
  )('reports %s support', async (support, controller, expected) => {
    getCapability.mockResolvedValue({...enabledCapability, controller});
    render();

    await vi.waitFor(() => {
      expect(onCapabilityStateChange).toHaveBeenLastCalledWith({...expected, controllerSupport: support});
    });
  });

  it('reports no support while the auth mode is unknown', async () => {
    getCapability.mockResolvedValue({...enabledCapability,
      controller: {support: 'unknown', auth: 'unknown', enabled: false}});
    render();

    await vi.waitFor(() => expect(getCapability).toHaveBeenCalled());
    await vi.waitFor(() => {
      expect(onCapabilityStateChange).toHaveBeenLastCalledWith({
        visible: false,
        available: false,
        controllerSupport: undefined,
      });
    });
  });
});

describe('GeneralSettings rejected controller token', () => {
  it('says the device rejected the saved token and stops claiming a token is set', async () => {
    getCapability.mockResolvedValue(invalidCapability);
    await setLocale('en');
    render();

    await vi.waitFor(() => {
      expect(target.querySelector('#mndw-controller-token')).not.toBeNull();
    });

    const alert = target.querySelector('.persistent-rci-invalid[role="alert"]');

    expect(alert?.textContent).toContain('The device rejected the saved controller token');
    expect(target.querySelector('#mndw-controller-token')?.getAttribute('placeholder')).toBe(
      'Saved token was rejected',
    );
    expect(recheckButton()).toBeDefined();
  });

  it('localizes the alert, placeholder and re-check action in Russian', async () => {
    getCapability.mockResolvedValue(invalidCapability);
    await setLocale('ru');
    render();

    try {
      await vi.waitFor(() => {
        expect(target.querySelector('.persistent-rci-invalid')).not.toBeNull();
      });

      expect(target.querySelector('.persistent-rci-invalid')?.textContent).toContain('Устройство отклонило');
      expect(target.querySelector('#mndw-controller-token')?.getAttribute('placeholder')).toBe(
        'Сохранённый токен отклонён',
      );
      expect(
        [...target.querySelectorAll('mndw-button')].some((button) =>
          button.textContent?.trim() === 'Перепроверить сохранённый токен'
        ),
      ).toBe(true);
    } finally {
      await setLocale('en');
    }
  });

  it.each(['supported', 'needs-token', 'unsupported'] as const)(
    'shows neither the alert nor the re-check action for %s support',
    async (support) => {
      getCapability.mockResolvedValue({...enabledCapability, controller: {support, auth: 'token', enabled: true}});
      render();

      await vi.waitFor(() => {
        expect(target.querySelector('#mndw-controller-token')).not.toBeNull();
      });

      expect(target.querySelector('.persistent-rci-invalid')).toBeNull();
      expect(recheckButton()).toBeUndefined();
    },
  );

  it('re-checks the stored token without a typed one and returns to supported', async () => {
    getCapability.mockResolvedValueOnce(invalidCapability).mockResolvedValue({
      ...enabledCapability,
      controller: {support: 'supported', auth: 'token', enabled: true},
    });
    recheckController.mockResolvedValueOnce({result: 'valid'});
    await setLocale('en');
    render();

    await vi.waitFor(() => expect(recheckButton()).toBeDefined());

    recheckButton()?.click();

    await vi.waitFor(() => expect(recheckController).toHaveBeenCalledOnce());
    expect(recheckController).toHaveBeenCalledWith();

    await vi.waitFor(() => {
      flushSync();
      expect(target.querySelector('.persistent-rci-invalid')).toBeNull();
    });

    expect(recheckButton()).toBeUndefined();
    expect(target.querySelector('#mndw-controller-token')?.getAttribute('placeholder')).toBe('Token is set');
    expect(toast.toasts[0]).toMatchObject({variant: 'success', message: 'Controller token is valid'});
  });

  it('keeps the alert when the device still rejects the stored token', async () => {
    getCapability.mockResolvedValue(invalidCapability);
    recheckController.mockResolvedValueOnce({result: 'invalid-token'});
    await setLocale('en');
    render();

    await vi.waitFor(() => expect(recheckButton()).toBeDefined());

    recheckButton()?.click();

    await vi.waitFor(() => expect(recheckController).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      flushSync();
      expect(toast.toasts[0]).toMatchObject({variant: 'error', message: 'Controller token rejected'});
    });

    expect(target.querySelector('.persistent-rci-invalid[role="alert"]')).not.toBeNull();
    expect(recheckButton()).toBeDefined();
  });

  it('reports an unreachable device from the re-check and keeps the alert', async () => {
    getCapability.mockResolvedValue(invalidCapability);
    recheckController.mockRejectedValueOnce(new PersistentRciSessionError('RCI_DEVICE_UNREACHABLE', 502));
    await setLocale('en');
    render();

    await vi.waitFor(() => expect(recheckButton()).toBeDefined());

    recheckButton()?.click();

    await vi.waitFor(() => {
      flushSync();
      expect(toast.toasts[0]).toMatchObject({variant: 'error', message: 'Device unreachable'});
    });

    expect(target.querySelector('.persistent-rci-invalid')).not.toBeNull();
  });
});

describe('GeneralSettings controller-test results', () => {
  it.each(
    [
      {
        locale: 'en',
        result: 'valid',
        expected: 'Controller token is valid',
        feedback: 'toast',
      },
      {
        locale: 'en',
        result: 'invalid-token',
        expected: 'Controller token rejected',
        feedback: 'alert',
      },
      {
        locale: 'en',
        result: 'unsupported-firmware',
        expected: 'Update device firmware to enable background device access.',
        feedback: 'status',
      },
      {
        locale: 'en',
        result: 'unreachable',
        expected: 'Device unreachable',
        feedback: 'toast',
      },
      {
        locale: 'ru',
        result: 'unreachable',
        expected: 'Устройство недоступно',
        feedback: 'toast',
      },
    ] as const,
  )('shows translated $result result in $locale', async ({locale, result, expected, feedback}) => {
    await setLocale(locale);
    getCapability.mockResolvedValueOnce({
      ...enabledCapability,
      controller: {support: 'needs-token', auth: 'token', enabled: true},
    });
    testController.mockResolvedValueOnce({result});
    render();

    try {
      await vi.waitFor(() => {
        expect(target.querySelector('#mndw-controller-token')).not.toBeNull();
      });

      const tokenInput = target.querySelector<HTMLElement & {value: string}>('#mndw-controller-token');

      if (tokenInput === null) {
        throw new Error('controller token input not rendered');
      }

      tokenInput.value = 'test-token';

      tokenInput.dispatchEvent(new Event('input', {bubbles: true}));
      flushSync();

      const testButtonLabel = locale === 'en' ? 'Test' : 'Проверить';
      const testButton = [...target.querySelectorAll('mndw-button')].find((button) =>
        button.textContent?.trim() === testButtonLabel
      );

      testButton?.click();

      await vi.waitFor(() => expect(testController).toHaveBeenCalledWith('test-token'));

      await vi.waitFor(() => {
        flushSync();

        const resultParagraph = [...target.querySelectorAll('p')].find((paragraph) =>
          paragraph.textContent?.trim() === expected
        );

        if (feedback === 'toast') {
          expect(resultParagraph).toBeUndefined();
          expect(toast.toasts[0]).toMatchObject({
            variant: result === 'valid' ? 'success' : 'error',
            message: expected,
          });
        } else {
          expect(resultParagraph).toBeDefined();
          expect(resultParagraph?.getAttribute('role')).toBe(feedback);
        }

        if (feedback === 'alert') {
          expect(resultParagraph?.classList.contains('unsupported-banner')).toBe(true);
        }
      });
    } finally {
      await setLocale('en');
    }
  });
});

describe('GeneralSettings remembered client connections', () => {
  const FORGET = 'Forget remembered connections';

  function forgetButton(): HTMLElement | undefined {
    return [...target.querySelectorAll<HTMLElement>('mndw-button')].find((button) =>
      button.textContent?.trim() === FORGET
    );
  }

  async function renderWith(capability: PersistentRciCapability): Promise<void> {
    getCapability.mockResolvedValue(capability);
    render();

    await vi.waitFor(() => {
      expect(getCapability).toHaveBeenCalled();
      expect(target.querySelector('#mndw-background-router-access mndw-spinner')).toBeNull();
    });
  }

  it('is a group with its own h3 in the block: what is remembered, for how long, and the button', async () => {
    await renderWith(enabledCapability);

    const section = target.querySelector<HTMLElement>('#mndw-background-router-access');
    const group = forgetButton()?.closest('.client-links');

    expect(section?.querySelector('h2')?.textContent).toBe('Background device access');
    expect(group?.querySelector('h3')?.textContent).toBe('Remembered client connections');
    expect(group?.querySelector('p')?.textContent).toBe(
      'While background access is on, mndw remembers for 90 days how clients connect: by cable or Wi-Fi.',
    );
    expect(section?.querySelector('.persistent-rci-hint')?.textContent ?? '').not.toContain('remembers');
  });

  it('offers them also while the features are off, and with a controller token', async () => {
    await renderWith(disabledCapability);

    expect(forgetButton()).toBeDefined();

    await unmount(component as ReturnType<typeof mount>);

    component = undefined;

    document.body.innerHTML = '';

    await renderWith({...enabledCapability, controller: {support: 'supported', auth: 'token', enabled: true}});

    expect(forgetButton()).toBeDefined();
  });

  function sectionText(): string {
    return target.querySelector<HTMLElement>('#mndw-background-router-access')?.textContent ?? '';
  }

  function positions(...parts: string[]): number[] {
    const text = sectionText();

    return parts.map((part) => text.indexOf(part));
  }

  function expectInOrder(...parts: string[]): void {
    const found = positions(...parts);

    expect(found.every((position) => position > -1), `${parts.join(' | ')} at ${found.join(', ')}`).toBe(true);
    expect([...found].sort((left, right) => left - right)).toEqual(found);
  }

  it('is the last part of the block in every state that has the switch', async () => {
    const extender = {identity: 'cid-1', name: 'Kitchen', eligible: true, state: 'live' as const};
    const states: Array<[string, PersistentRciCapability]> = [
      ['access off', {...disabledCapability, controller: {support: 'supported', auth: 'token', enabled: false}}],
      ['token needed', {...disabledCapability, controller: {support: 'needs-token', auth: 'token', enabled: false}}],
      ['token set', {...enabledCapability, controller: {support: 'supported', auth: 'token', enabled: true},
        extenders: [extender]}],
      ['token rejected', {...enabledCapability, controller: {support: 'invalid', auth: 'token', enabled: true}}],
      ['firmware without a token', {...enabledCapability, extenders: [extender]}],
      ['no extenders to list', {...enabledCapability, device: {mode: 'other', active: 'ap', mwsComponent: 'present'}}],
    ];

    for (const [label, capability] of states) {
      await renderWith(capability);

      const section = target.querySelector<HTMLElement>('#mndw-background-router-access');
      const group = forgetButton()?.closest('.client-links');

      expect(group, label).toBeTruthy();
      expect(section?.lastElementChild, label).toBe(group);

      await unmount(component as ReturnType<typeof mount>);

      component = undefined;

      document.body.innerHTML = '';
    }
  });

  it('puts the token field, its buttons and the extenders before the group', async () => {
    await renderWith({...enabledCapability, controller: {support: 'supported', auth: 'token', enabled: true}});

    expectInOrder(
      'Configure background device access',
      'Controller token',
      'Test',
      'Save',
      'Clear controller access',
      'Extenders (',
      'Remembered client connections',
      'Forget remembered connections',
    );
  });

  it('offers nothing while the state of the features is unknown', async () => {
    await renderWith({...enabledCapability, controller: {support: 'unknown', auth: 'unknown', enabled: false}});

    expect(forgetButton()).toBeUndefined();
    expect(target.textContent).not.toContain('Remembered client connections');
  });

  it('asks first with the accepted text and deletes nothing when the person declines', async () => {
    confirmHost.mockResolvedValue(false);

    await renderWith(enabledCapability);

    forgetButton()?.click();

    await vi.waitFor(() => expect(confirmHost).toHaveBeenCalledTimes(1));

    expect(confirmHost.mock.calls[0]?.[1]).toMatchObject({
      title: FORGET,
      message: 'The device will forget how clients connected. Continue?',
      danger: true,
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(forgetRememberedLinks).not.toHaveBeenCalled();
  });

  it('deletes once the person confirms, and says so', async () => {
    await renderWith(enabledCapability);

    forgetButton()?.click();

    await vi.waitFor(() => expect(forgetRememberedLinks).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({variant: 'success', message: 'Remembered connections forgotten'})
    );
  });

  it('says so also when the page was left before the deletion ended', async () => {
    let done: () => void = () => undefined;

    forgetRememberedLinks.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        done = resolve;
      }),
    );

    await renderWith(enabledCapability);

    forgetButton()?.click();

    await vi.waitFor(() => expect(forgetRememberedLinks).toHaveBeenCalledTimes(1));

    await unmount(component as ReturnType<typeof mount>);

    component = undefined;

    done();

    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({variant: 'success', message: 'Remembered connections forgotten'})
    );
  });

  it('shows no success message when the person declines or the deletion fails', async () => {
    confirmHost.mockResolvedValueOnce(false);

    await renderWith(enabledCapability);

    forgetButton()?.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(toast.toasts).toHaveLength(0);

    forgetRememberedLinks.mockRejectedValueOnce(new Error('disk'));

    flushSync();
    forgetButton()?.click();

    await vi.waitFor(() => expect(toast.toasts[0]?.variant).toBe('error'));

    expect(toast.toasts.filter((entry) => entry.variant === 'success')).toHaveLength(0);
  });

  it('shows the existing request-failed text when the deletion fails, and lets the person try again', async () => {
    forgetRememberedLinks.mockRejectedValueOnce(new Error('disk'));

    await renderWith(enabledCapability);

    forgetButton()?.click();

    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({
        variant: 'error',
        message: 'Background device access request failed',
      })
    );

    flushSync();

    expect(forgetButton()?.hasAttribute('disabled')).toBe(false);
  });

  it('opens one confirmation for two clicks in a row, and none is left disabled after a decline', async () => {
    confirmHost.mockResolvedValue(false);

    await renderWith(enabledCapability);

    forgetButton()?.click();
    forgetButton()?.click();

    await vi.waitFor(() => expect(confirmHost).toHaveBeenCalledTimes(1));

    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    flushSync();

    expect(confirmHost).toHaveBeenCalledTimes(1);
    expect(forgetButton()?.hasAttribute('disabled')).toBe(false);
  });

  it('shows the failure also when the page was left before the deletion ended', async () => {
    let fail: (error: Error) => void = () => undefined;

    forgetRememberedLinks.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
    );

    await renderWith(enabledCapability);

    forgetButton()?.click();

    await vi.waitFor(() => expect(forgetRememberedLinks).toHaveBeenCalledTimes(1));

    await unmount(component as ReturnType<typeof mount>);

    component = undefined;

    fail(new Error('disk'));

    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({
        variant: 'error',
        message: 'Background device access request failed',
      })
    );
  });

  it('is in Russian with the accepted texts', async () => {
    await setLocale('ru');
    await renderWith(enabledCapability);

    expect(target.textContent).toContain('Запомненные подключения клиентов');
    expect(target.textContent).toContain(
      'Пока фоновый доступ включён, mndw запоминает на 90 дней, как подключаются клиенты: по кабелю или Wi-Fi.',
    );

    const button = [...target.querySelectorAll<HTMLElement>('mndw-button')].find((candidate) =>
      candidate.textContent?.trim() === 'Забыть запомненные подключения'
    );

    button?.click();

    await vi.waitFor(() => expect(confirmHost).toHaveBeenCalledTimes(1));

    expect(confirmHost.mock.calls[0]?.[1]).toMatchObject({
      title: 'Забыть запомненные подключения',
      message: 'Устройство забудет, как подключались клиенты. Продолжить?',
    });

    await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Запомненные подключения забыты'));
  });
});
