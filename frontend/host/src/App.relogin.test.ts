// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import App from './App.svelte';
import {createHostServices} from './host-services.js';
import {loadPlugins} from './runtime/plugin-loader.js';
import {appState, beginAuthRun, finishAuthRun} from './state/app.svelte.js';
import {FakeWebSocket} from './testing/fake-web-socket.js';

const PLUGIN_EVENT = {
  id: '01J5KZ00000000000000000001',
  ts: 1725552000123,
  topic: 'plugin.installed',
  source: 'internal',
  payload: {name: 'x', version: '1.0.0'},
};

let component: ReturnType<typeof mount> | undefined;
let services: ReturnType<typeof createHostServices> | undefined;

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);
  }

  component = undefined;

  services?.registry.clear();

  document.body.innerHTML = '';
  appState.authenticated = false;
  appState.ready = false;

  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** A daemon that answers the way the real one does: hello on the first subscribe, an empty replay and history. */
function stubDaemon(sockets: FakeWebSocket[], pluginEventOnFirstSocket: boolean): void {
  class AnsweringSocket extends FakeWebSocket {
    constructor() {
      super();
      sockets.push(this);
      setTimeout(() => this.open());
    }

    public override send(message: string): void {
      super.send(message);

      const request = JSON.parse(message) as {type: string; id?: number};
      const isFirstMessage = this.sent.length === 1;

      setTimeout(() => {
        if (this.readyState !== 1) {
          return;
        }

        if (request.type === 'subscribe' && isFirstMessage) {
          this.receive({type: 'hello', ringSize: 1024});
        }

        if (request.type === 'replay') {
          this.receive({type: 'replay', events: [], hasMore: false});
        }

        if (request.type === 'history') {
          if (pluginEventOnFirstSocket && sockets.length === 1) {
            this.receive({type: 'event', event: PLUGIN_EVENT});
          }

          this.receive({type: 'history', id: request.id, events: []});
        }
      });
    }
  }

  vi.stubGlobal('WebSocket', AnsweringSocket as unknown as typeof WebSocket);
}

/** What a sign-in does to the shell: a plugin load run, then the shell is ready. */
async function signIn(hostServices: ReturnType<typeof createHostServices>): Promise<void> {
  const generation = beginAuthRun(hostServices.toast);

  await loadPlugins({
    fetchList: () => Promise.resolve([]),
    registry: hostServices.registry,
    catalogService: hostServices.catalog,
    pluginStylesheets: hostServices.pluginStylesheets,
    toast: hostServices.toast,
    getLocale: () => hostServices.locale.getLocale(),
  });

  finishAuthRun(generation);
  hostServices.router.create(hostServices.registry);

  appState.authenticated = true;
  appState.ready = true;

  flushSync();
}

function signOut(): void {
  appState.authenticated = false;
  appState.ready = false;

  flushSync();
}

describe('signing in again in the same tab', () => {
  it.each([false, true])(
    'reads the plugin list and opens the event socket once per sign-in (plugin event seen before: %s)',
    async (eventSeen) => {
      vi.useFakeTimers();

      const sockets: FakeWebSocket[] = [];

      stubDaemon(sockets, eventSeen);

      services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});

      const listPlugins = vi.spyOn(services.mgmtClient, 'listPlugins').mockResolvedValue([]);

      vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(null);

      const target = document.createElement('div');

      document.body.appendChild(target);
      defineMndwUi({overlay: services.overlay, initialLocale: services.locale.getLocale()});

      component = mount(App, {target, props: {services}});

      await signIn(services);
      await vi.advanceTimersByTimeAsync(5000);

      // The event of the first session makes the one read; without one the first socket has nothing to resync.
      expect({sockets: sockets.length, reads: listPlugins.mock.calls.length}).toEqual({
        sockets: 1,
        reads: eventSeen ? 1 : 0,
      });

      signOut();

      await vi.advanceTimersByTimeAsync(50);

      listPlugins.mockClear();

      await signIn(services);
      await vi.advanceTimersByTimeAsync(5000);

      // The second socket resyncs the list once; every read that follows must not start the service over.
      expect({sockets: sockets.length, reads: listPlugins.mock.calls.length}).toEqual({sockets: 2, reads: 1});
    },
  );
});
