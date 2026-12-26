// @vitest-environment happy-dom
import {createBackendClient} from '@mndw/sdk-internal';
import {EMPTY, Subject, type Subscription} from 'rxjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {appState, beginAuthRun, finishAuthRun, resetToLogin} from './state/app.svelte.js';
import {createHostServices} from './host-services.js';
import {onSessionLost, sessionLost$} from './services/session-expiry.js';
import {messageForError} from './services/mgmt-client.js';
import {ToastStore} from './services/toast/toast.svelte.js';

const unauthorized = (): Response =>
  new Response(
    JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'no session'}}),
    {
      status: 401,
      headers: {'Content-Type': 'application/json', 'X-Mndw-Error': '1'},
    },
  );

// Stands in for the store of the graph under test; reset and auth runs mute this one.
const toast = new ToastStore();
const subscriptions: Subscription[] = [];

function start(respond: () => Promise<Response> = () => Promise.resolve(unauthorized())) {
  const services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>().mockImplementation(respond)});
  const reset = vi.fn(() => resetToLogin(toast));

  toast.clear();

  appState.authenticated = true;

  finishAuthRun(beginAuthRun(toast));
  subscriptions.push(onSessionLost(sessionLost$(services.rci, services.sessionExpiry), reset));

  return {services, reset};
}

afterEach(() => {
  for (const subscription of subscriptions.splice(0)) {
    subscription.unsubscribe();
  }

  resetToLogin(toast);
  toast.setMuted(false);
  toast.clear();
});

const failWithToast = async (request: Promise<unknown>): Promise<void> => {
  try {
    await request;
  } catch (error) {
    toast.error(messageForError(error, (key) => key, () => ''));
  }
};

describe('session loss', () => {
  it('a 401 from mgmt leads to login without a toast', async () => {
    const {services, reset} = start();

    await failWithToast(services.mgmtClient.getTelemetry());

    expect(reset).toHaveBeenCalledTimes(1);
    expect(appState.authenticated).toBe(false);
    expect(appState.loginError).toBe('Your session has expired. Please log in again.');
    expect(toast.toasts).toHaveLength(0);
  });

  it('an RCI auth error also says the session has expired', () => {
    const authError$ = new Subject<void>();
    const {reset} = start();

    subscriptions.push(
      onSessionLost(sessionLost$({authError$, stopHeartbeat: vi.fn()}, {expired$: EMPTY}), reset),
    );
    authError$.next();

    expect(appState.authenticated).toBe(false);
    expect(appState.loginError).toBe('Your session has expired. Please log in again.');
  });

  it('several 401s, including trailing ones, give one reset and no toast', async () => {
    const {services, reset} = start();

    await Promise.all([
      failWithToast(services.mgmtClient.getTelemetry()),
      failWithToast(services.mgmtClient.getTelemetry()),
      failWithToast(services.selfUpdateClient.check()),
    ]);

    expect(reset).toHaveBeenCalledTimes(1);
    expect(toast.toasts).toHaveLength(0);
  });

  it('a 401 from a plugin backend leads to login and the plugin still gets its error', async () => {
    const {services, reset} = start();
    const backend = createBackendClient(
      'demo',
      {routes: {e1: {transport: 'http', method: 'GET', path: 'run'}}, approval: 'approved', enabled: true},
      {
        fetch: () => Promise.resolve(unauthorized()),
        origin: 'https://host',
        onUnauthorized: services.sessionExpiry.guard(),
      },
    );

    await expect(backend.call('e1')).rejects.toMatchObject({name: 'BackendError', code: 'UNAUTHORIZED'});
    expect(reset).toHaveBeenCalledTimes(1);
    expect(appState.authenticated).toBe(false);
  });

  it('a 401 while the authenticated init is still running gives no reset', async () => {
    const {services, reset} = start();

    beginAuthRun(toast);
    await failWithToast(services.mgmtClient.getTelemetry());

    expect(reset).not.toHaveBeenCalled();
    expect(appState.authenticated).toBe(true);
    expect(appState.loginError).toBeNull();
  });

  it('a 401 that arrives after logout does not reset, message, or toast', async () => {
    let respond: (response: Response) => void = () => {};
    const {services, reset} = start(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const pending = failWithToast(services.mgmtClient.getTelemetry());

    resetToLogin(toast);
    respond(unauthorized());
    await pending;

    expect(reset).not.toHaveBeenCalled();
    expect(appState.loginError).toBeNull();
    expect(toast.toasts).toHaveLength(0);
  });

  it('a 401 that arrives during a login run gives no reset', async () => {
    let respond: (response: Response) => void = () => {};
    const {services, reset} = start(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const pending = failWithToast(services.mgmtClient.getTelemetry());

    resetToLogin(toast);

    appState.authenticated = true;

    finishAuthRun(beginAuthRun(toast));
    respond(unauthorized());
    await pending;

    expect(reset).not.toHaveBeenCalled();
    expect(appState.authenticated).toBe(true);
  });
});
