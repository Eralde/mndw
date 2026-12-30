// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {createHostServices} from '../../host-services.js';
import {createHostServicesContext} from '../../host-services-context.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import {ToastStore} from '../../services/toast/toast.svelte.js';
import {appState, beginAuthRun, finishAuthRun, resetToLogin} from '../../state/app.svelte.js';
import diagnosticsSource from './DiagnosticsSettings.svelte?raw';

const {downloadDiagnostics, fetchWithDeadline} = vi.hoisted(() => ({
  downloadDiagnostics: vi.fn<typeof import('../../services/diagnostics.service.js').downloadDiagnostics>(),
  fetchWithDeadline: vi.fn<typeof import('../../services/pristine-fetch.js').fetchWithDeadline>(),
}));

vi.mock('../../services/diagnostics.service.js', () => ({
  downloadDiagnostics,
}));

vi.mock('../../services/pristine-fetch.js', () => ({
  fetchWithDeadline,
  pristineFetch: fetchWithDeadline,
}));

import DiagnosticsSettings from './DiagnosticsSettings.svelte';

// The graph owns its store; the tests keep one here and inject it into the graph they mount.
const toast = new ToastStore();

let target: HTMLDivElement;
let component: ReturnType<typeof mount> | undefined;

beforeAll(() => {
  defineMndwUi();
});

beforeEach(() => {
  downloadDiagnostics.mockReset().mockResolvedValue(undefined);
  fetchWithDeadline.mockReset();
  toast.clear();
});

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);

    component = undefined;
  }

  toast.clear();
  resetToLogin(toast);
  toast.setMuted(false);
  vi.restoreAllMocks();

  document.body.innerHTML = '';
});

function mockObjectUrlApi(): () => void {
  const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

  Object.defineProperty(
    URL,
    'createObjectURL',
    {
      configurable: true,
      value: vi.fn(() => 'blob:diagnostics'),
    },
  );
  Object.defineProperty(
    URL,
    'revokeObjectURL',
    {
      configurable: true,
      value: vi.fn(),
    },
  );

  return (): void => {
    if (createDescriptor === undefined) {
      Reflect.deleteProperty(URL, 'createObjectURL');
    } else {
      Object.defineProperty(URL, 'createObjectURL', createDescriptor);
    }

    if (revokeDescriptor === undefined) {
      Reflect.deleteProperty(URL, 'revokeObjectURL');
    } else {
      Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor);
    }
  };
}

describe('DiagnosticsSettings download feedback', () => {
  it('shows a failed download as an error toast without a lasting alert', async () => {
    downloadDiagnostics.mockRejectedValueOnce(new Error('private failure detail'));

    target = document.createElement('div');

    document.body.appendChild(target);

    component = mount(
      DiagnosticsSettings,
      {
        target,
        context: createHostServicesContext({...createHostServices(), toast}),
        props: {active: false},
      },
    );

    flushSync();

    target.querySelector('mndw-button')?.click();

    await vi.waitFor(() =>
      expect(toast.toasts[0]).toMatchObject({
        variant: 'error',
        message: hostT('settings.diagnostics-failed'),
      })
    );
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(target.textContent).not.toContain('private failure detail');
  });

  it('reuses the download error toast and dismisses it after a successful retry', async () => {
    const requests: Array<{resolve: () => void; reject: (error: Error) => void}> = [];

    downloadDiagnostics.mockImplementation(() => {
      return new Promise<void>((resolve, reject) => {
        requests.push({resolve, reject});
      });
    });

    target = document.createElement('div');

    document.body.appendChild(target);

    component = mount(
      DiagnosticsSettings,
      {
        target,
        context: createHostServicesContext({...createHostServices(), toast}),
        props: {active: false},
      },
    );

    flushSync();

    const button = target.querySelector('mndw-button');

    button?.click();
    requests[0]?.reject(new Error('private failure detail'));
    await vi.waitFor(() => expect(toast.toasts).toHaveLength(1));

    button?.click();
    requests[1]?.reject(new Error('private failure detail'));
    await vi.waitFor(() => expect(target.textContent).toContain('Download diagnostics'));

    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]?.key).toBe('settings.diagnostics.download');

    button?.click();
    requests[2]?.resolve();
    await vi.waitFor(() => expect(target.textContent).toContain('Download diagnostics'));

    expect(toast.toasts).toHaveLength(0);
  });
});

describe('DiagnosticsSettings lifetime', () => {
  it('reports a session expiry when diagnostics endpoints answer 401', async () => {
    const actualDiagnostics = await vi.importActual<typeof import('../../services/diagnostics.service.js')>(
      '../../services/diagnostics.service.js',
    );
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'no session'}}),
        {
          status: 401,
          headers: {'Content-Type': 'application/json'},
        },
      ),
    );
    const services = createHostServices({fetch});
    const expired = vi.fn();
    const subscription = services.sessionExpiry.expired$.subscribe(expired);
    const restoreObjectUrl = mockObjectUrlApi();

    downloadDiagnostics.mockImplementation((dependencies, restOptions) => {
      return actualDiagnostics.downloadDiagnostics(dependencies, restOptions);
    });
    fetchWithDeadline.mockImplementation((input, init) => fetch(input, init));

    appState.authenticated = true;

    finishAuthRun(beginAuthRun(toast));

    target = document.createElement('div');

    document.body.appendChild(target);

    component = mount(
      DiagnosticsSettings,
      {
        target,
        context: createHostServicesContext({...services, toast}),
        props: {active: false},
      },
    );

    flushSync();

    try {
      target.querySelector('mndw-button')?.click();

      await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([input]) => {
        if (typeof input === 'string') {
          return input;
        }

        if (input instanceof URL) {
          return input.href;
        }

        return input.url;
      })).toEqual([
        '/api/mndw/diagnostics/export',
        '/api/mndw/rci-session/capability',
      ]);
    } finally {
      subscription.unsubscribe();
      restoreObjectUrl();
    }
  });

  it('does not show a toast when the download fails after unmount', async () => {
    let rejectRequest: ((error: Error) => void) | undefined;

    const request = new Promise<void>((_resolve, reject) => {
      rejectRequest = reject;
    });

    downloadDiagnostics.mockReturnValueOnce(request);

    target = document.createElement('div');

    document.body.appendChild(target);

    component = mount(
      DiagnosticsSettings,
      {
        target,
        context: createHostServicesContext({...createHostServices(), toast}),
        props: {active: false},
      },
    );

    flushSync();

    target.querySelector('mndw-button')?.click();
    await vi.waitFor(() => expect(downloadDiagnostics).toHaveBeenCalledOnce());
    await unmount(component);

    component = undefined;

    rejectRequest?.(new Error('private failure detail'));
    await request.catch(() => {});

    expect(toast.toasts).toHaveLength(0);
  });
});

describe('DiagnosticsSettings layout', () => {
  // jsdom computes no layout, so the rule is checked in the stylesheet text.
  it('keeps the section grid to one column that can shrink below its content', () => {
    expect(diagnosticsSource).toMatch(
      /\.mndw-diagnostics-settings\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/u,
    );
  });

  it('reads and shows the plugin backend status only while its tab is shown', async () => {
    const getRuntime = vi.fn().mockResolvedValue({
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 4,
      maxSupervisedServices: 8,
      currentExec: 0,
      reservedServices: 0,
      supportedServiceProtocols: [1],
      maxUploadBytes: 1,
      opkgTimeoutMs: 1,
    });
    const listPlugins = vi.fn().mockResolvedValue([]);
    const services = {...createHostServices(), toast, mgmtClient: {getRuntime, listPlugins} as never};

    target = document.createElement('div');

    document.body.appendChild(target);

    component = mount(
      DiagnosticsSettings,
      {target, context: createHostServicesContext(services), props: {active: false}},
    );

    flushSync();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(target.querySelector('.mndw-plugin-diagnostics')).toBeNull();
    expect(getRuntime).not.toHaveBeenCalled();
    expect(listPlugins).not.toHaveBeenCalled();

    await unmount(component);

    component = mount(
      DiagnosticsSettings,
      {target, context: createHostServicesContext(services), props: {active: true}},
    );

    flushSync();

    await vi.waitFor(() => expect(target.querySelector('.mndw-backend-status')).not.toBeNull());
    expect(target.querySelector('.mndw-plugin-diagnostics [slot="title"]')?.textContent).toBe('Plugin backend status');
    expect(getRuntime).toHaveBeenCalledOnce();
    expect(listPlugins).toHaveBeenCalledOnce();
  });
});
