// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {SDK_VERSION} from '@mndw/sdk';

import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import CapabilityReview from './CapabilityReview.svelte';
import {createTestLocaleController} from '../../../testing/test-locale.js';

const {setLocale} = createTestLocaleController();

const baseEntry: PluginListEntry = {
  name: 'review-test',
  type: 'widget',
  version: '1.0.0',
  label: 'Review test',
  entry: 'index.js',
  source: 'upload',
  approval: 'pending',
  enabled: false,
  backend: {routes: {}},
  size: {w: 4, h: 3},
};

function mountReview(
  entry: PluginListEntry,
  headingLevel?: 3 | 4,
): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(CapabilityReview, {target, props: {entry, headingLevel}});

  flushSync();

  return {component, target};
}

describe('CapabilityReview', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders declared route values', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      backend: {
        routes: {
          status: {transport: 'http', method: 'GET', path: 'status'},
          restart: {transport: 'http', method: 'POST', path: 'restart'},
          events: {transport: 'websocket', path: 'events', protocols: ['json', 'cbor']},
          logs: {transport: 'websocket', path: 'logs'},
        },
      },
    });

    expect(target.textContent).toContain('status: GET status');
    expect(target.textContent).toContain('restart: POST restart');
    expect(target.textContent).toContain('events: events (json, cbor)');
    expect(target.textContent).toContain('logs: logs');

    void unmount(component);
  });

  it('updates capability labels after a locale commit', async () => {
    const {component, target} = mountReview({
      ...baseEntry,
      backend: {routes: {status: {transport: 'http', method: 'GET', path: 'status'}}},
    });

    try {
      expect(target.textContent).toContain('Routes');

      await setLocale('ru');
      flushSync();

      expect(target.textContent).toContain('Маршруты');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('renders no route section for an empty descriptor', () => {
    const {component, target} = mountReview(baseEntry);

    expect(target.textContent).not.toContain('Routes');

    void unmount(component);
  });
});

describe('CapabilityReview capability summary', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders backend kind, packages, args, public routes, and capabilities', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      review: {kind: 'service', packages: ['ttyd'], args: ['--foreground'], publicRoutes: ['health']},
      capabilities: ['persistent-rci-session:read'],
      backend: {routes: {health: {transport: 'http', method: 'GET', path: 'health'}}},
    });

    expect(target.textContent).toContain('Background process');
    expect(target.textContent).toContain('ttyd');
    expect(target.textContent).toContain('--foreground');
    expect(target.textContent).toContain('Public routes');
    expect(target.textContent).toContain('health');
    expect(target.textContent).toContain('persistent-rci-session:read');

    void unmount(component);
  });

  it('warns that the plugin runs its own script on delete, and names the file as text', () => {
    const name = 'backend/<b>x</b>\u202Eremove.sh';
    const {component, target} = mountReview({
      ...baseEntry,
      review: {kind: 'exec', removeCommand: name},
      backend: {routes: {}},
    });
    const line = target.querySelector('.mndw-cap__script');

    expect(line?.textContent).toBe('Runs its own script on the device when you delete it: backend/<b>x</b>remove.sh');
    expect(line?.querySelector('b')).toBeNull();

    void unmount(component);
  });

  it('says how many history series the plugin keeps on the device, and nothing for a plugin without any', () => {
    const withHistory = mountReview({...baseEntry, review: {kind: 'service', historySeries: 3}});

    expect(withHistory.target.querySelector('.mndw-cap__history')?.textContent).toBe(
      'Keeps history on the device: 3 series',
    );

    void unmount(withHistory.component);

    const without = mountReview({...baseEntry, review: {kind: 'service'}});

    expect(without.target.querySelector('.mndw-cap__history')).toBeNull();

    void unmount(without.component);
  });

  it('does not say "a command per request" for an exec backend with no routes, and still does for one with routes', () => {
    const noRoutes = mountReview({...baseEntry, review: {kind: 'exec', removeCommand: 'backend/remove.sh'},
      backend: {routes: {}}});

    expect(noRoutes.target.querySelector('.mndw-cap__kind')).toBeNull();
    expect(noRoutes.target.querySelector('.mndw-cap__script')).not.toBeNull();

    void unmount(noRoutes.component);

    const withRoutes = mountReview({
      ...baseEntry,
      review: {kind: 'exec'},
      backend: {routes: {run: {transport: 'http', method: 'GET', path: 'run'}}},
    });

    expect(withRoutes.target.querySelector('.mndw-cap__kind')?.textContent?.trim()).toBe('Runs a command per request');

    void unmount(withRoutes.component);
  });

  it('omits sections the plugin does not declare', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      review: {kind: 'exec'},
      backend: {routes: {run: {transport: 'http', method: 'GET', path: 'run'}}},
    });

    expect(target.textContent).toContain('Runs a command per request');
    expect(target.querySelector('.mndw-cap__script')).toBeNull();
    expect(target.textContent).not.toContain('Installs packages');
    expect(target.textContent).not.toContain('Service arguments');
    expect(target.textContent).not.toContain('Public routes');
    expect(target.textContent).not.toContain('Capabilities');

    void unmount(component);
  });

  it('shows only the origin and the capabilities for a plugin without a backend', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      source: 'registry',
      origin: {keyId: '0123456789abcdef', authorId: 'a-7k2m9x', authorName: 'Ada', sha256: 'a'.repeat(64)},
      capabilities: ['events:wan', 'persistent-rci-session:write'],
    });

    expect(target.textContent).toContain('events:wan');
    expect(target.textContent).toContain('persistent-rci-session:write');
    expect(target.querySelector('.mndw-cap__origin')).not.toBeNull();

    for (const section of ['kind', 'runtime', 'script', 'host', 'exec', 'events']) {
      expect(target.querySelector(`.mndw-cap__${section}`), section).toBeNull();
    }

    for (const heading of ['Installs packages', 'Service arguments', 'Routes', 'Public routes', 'Host services']) {
      expect(target.textContent).not.toContain(heading);
    }

    void unmount(component);
  });

  it('renders an SDK compatibility warning from the plugin lock', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      lock: {sdkVersion: '2.0.0', sharedDependencies: {}},
    });

    expect(target.textContent).toContain('Version compatibility');
    expect(target.textContent).toContain('Built for @mndw/sdk 2.0.0');
    expect(target.textContent).toContain(`this dashboard provides ${SDK_VERSION}`);
    expect(target.textContent).toContain('You can still install it.');

    void unmount(component);
  });

  it.each([3, 4] as const)('renders the warning and section titles at heading level %i', (level) => {
    const {component, target} = mountReview(
      {
        ...baseEntry,
        lock: {sdkVersion: '2.0.0', sharedDependencies: {}},
        review: {kind: 'service', packages: ['curl'], args: []},
        capabilities: ['events:wan'],
      },
      level,
    );
    const titles = [...target.querySelectorAll(`h${level}`)].map((heading) => heading.textContent?.trim());

    expect(titles).toEqual([
      'Version compatibility',
      'Events the background process receives',
      'Installs packages',
    ]);
    expect(target.querySelectorAll(`h${level === 3 ? 4 : 3}`)).toHaveLength(0);

    void unmount(component);
  });

  it('uses neutral major-mismatch copy in English and Russian', async () => {
    const {component, target} = mountReview({
      ...baseEntry,
      lock: {sdkVersion: '2.0.0', sharedDependencies: {}},
    });
    const warning = target.querySelector<HTMLElement>('.mndw-version-warning');
    const sdkWarning = target.querySelector<HTMLElement>('.mndw-version-warning li');

    try {
      await setLocale('en');
      flushSync();

      expect(sdkWarning?.textContent?.toLowerCase()).not.toContain('newer');

      await setLocale('ru');
      flushSync();

      expect(sdkWarning?.textContent?.toLowerCase()).not.toContain('нов');
      expect(warning?.textContent).toContain('Совместимость версий');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });
});

const review = (capabilities: string[], runtime?: 'native-standalone' | 'native-guest' | 'embedded-lua') =>
  mountReview({
    ...baseEntry,
    review: {kind: 'service'},
    capabilities,
    backend: {...(runtime === undefined ? {} : {runtime}), routes: {}},
  });

describe('CapabilityReview runtime', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each(
    [
      ['native-standalone', 'Standalone native program'],
      ['native-guest', 'Native guest program in the plugin host'],
      ['embedded-lua', 'Embedded Lua script in the plugin host'],
    ] as const,
  )('shows the %s runtime', (runtime, text) => {
    const {component, target} = review([], runtime);

    expect(target.textContent).toContain(text);

    void unmount(component);
  });

  it('shows no runtime line when the backend descriptor has no runtime', () => {
    const {component, target} = mountReview(baseEntry);

    expect(target.querySelector('.mndw-cap__runtime')).toBeNull();

    void unmount(component);
  });

  it('translates the runtime line into Russian', async () => {
    const {component, target} = review([], 'embedded-lua');

    try {
      await setLocale('ru');
      flushSync();

      expect(target.textContent).toContain('Встроенный Lua-скрипт в хосте плагинов');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });
});

describe('CapabilityReview host services', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  const mountHosted = (backend: Partial<PluginListEntry['backend']>) =>
    mountReview({...baseEntry, review: {kind: 'service'}, backend: {runtime: 'native-guest', routes: {}, ...backend}});
  const hostLines = (target: HTMLElement) =>
    [...target.querySelectorAll('.mndw-cap__host li')].map((item) => item.textContent?.trim());

  it('lists the declared host services by name', () => {
    const {component, target} = mountHosted({hostServices: {core: 1, process: 2, dns: 1}});

    expect(hostLines(target)).toEqual([
      'core, version 1',
      'dns, version 1',
      'process, version 2',
    ]);

    void unmount(component);
  });

  it('does not show an implied core service', () => {
    const {component, target} = mountHosted({hostServices: {process: 1}});

    expect(hostLines(target)).toEqual(['process, version 1']);

    void unmount(component);
  });

  it('leaves the events service out of the host lines', () => {
    const {component, target} = mountHosted({hostServices: {core: 1, events: 1, process: 1}});

    expect(hostLines(target)).toEqual(['core, version 1', 'process, version 1']);

    void unmount(component);
  });

  it('shows no host heading when events is the only service', () => {
    const {component, target} = mountHosted({hostServices: {events: 1}});

    expect(target.querySelector('.mndw-cap__host')).toBeNull();

    void unmount(component);
  });

  it('shows no host section for a plugin that declares none', () => {
    const {component, target} = mountHosted({});

    expect(target.querySelector('.mndw-cap__host')).toBeNull();

    void unmount(component);
  });

  it('translates the host lines into Russian', async () => {
    const {component, target} = mountHosted({hostServices: {core: 1, dns: 1}});

    try {
      await setLocale('ru');
      flushSync();

      expect(hostLines(target)).toEqual(['core, версия 1', 'dns, версия 1']);
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });
});

describe('CapabilityReview programs', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  // The exact lines also pin that a launcher's own name is never echoed (spec 4.12).
  it.each(
    [
      [['exec:traceroute,ping'], ['runs: traceroute, ping']],
      [['exec:sh'], ['runs any program']],
      [['exec:*'], ['runs any program']],
      [['exec:start-stop-daemon,traceroute'], ['runs any program', 'runs: traceroute']],
      [['exec:./run.sh'], ['runs its own program: run.sh']],
      [['exec:*,./run.sh,./bin/probe'], ['runs any program', 'runs its own program: run.sh, bin/probe']],
      [['exec:traceroute', 'exec:ping'], ['runs: traceroute, ping']],
    ] as const,
  )('shows %j as the lines %j', (capabilities, lines) => {
    const {component, target} = review([...capabilities]);
    const shown = [...target.querySelectorAll('.mndw-cap__exec li')].map((item) => item.textContent?.trim());

    expect(shown).toEqual(lines);
    expect(target.textContent).not.toContain('exec:');

    void unmount(component);
  });

  it('shows other capabilities without the exec declaration', () => {
    const {component, target} = review(['exec:traceroute', 'persistent-rci-session:read']);

    expect(target.textContent).toContain('persistent-rci-session:read');
    expect(target.textContent).not.toContain('exec:traceroute');

    void unmount(component);
  });

  it('translates the program lines into Russian', async () => {
    const {component, target} = review(['exec:traceroute']);

    try {
      await setLocale('ru');
      flushSync();

      expect(target.textContent).toContain('запускает: traceroute');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });
});

const eventLines = (target: HTMLElement) =>
  [...target.querySelectorAll('.mndw-cap__events li')].map((item) => item.textContent?.trim());
const warningLines = (target: HTMLElement) =>
  [...target.querySelectorAll('.mndw-cap__events .mndw-cap__warning')].map((item) => item.textContent?.trim());

describe('CapabilityReview events', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows the event groups for a service backend, warnings first, and hides the raw strings', () => {
    const {component, target} = review([
      'events:wan,wifi',
      'events:auth',
      'events:mws',
      'events:port',
      'events:usb',
      'events:daemon',
      'events:firewall',
      'events:zigbee',
    ]);

    expect(target.querySelector('.mndw-cap__events .mndw-cap__title')?.textContent?.trim())
      .toBe('Events the background process receives');
    expect(eventLines(target)).toEqual([
      'logins: user names and IP addresses',
      'Internet, network, names and addresses of clients',
      'Wi-Fi clients',
      'Wi-Fi system extenders',
      'network ports',
      'drives and storage',
      'mndw and plugins',
      'device state',
      'zigbee',
    ]);
    expect(warningLines(target)).toEqual(['logins: user names and IP addresses']);
    expect(target.textContent).not.toContain('events:');

    void unmount(component);
  });

  it('warns about all events and shows no other group for *', () => {
    const {component, target} = review(['events:wan', 'events:*']);

    expect(eventLines(target)).toEqual(['all events, including logins with user names and IP addresses']);
    expect(warningLines(target)).toEqual(['all events, including logins with user names and IP addresses']);
    expect(target.textContent).not.toContain('events:');

    void unmount(component);
  });
});

describe('CapabilityReview events translation', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('translates the event section into Russian', async () => {
    const {component, target} = review(['events:auth,wifi,wan,mws,port,fs,plugin,button']);

    try {
      await setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-cap__events .mndw-cap__title')?.textContent?.trim())
        .toBe('События, которые получает фоновый процесс');
      expect(eventLines(target)).toEqual([
        'входы в систему: имена пользователей и IP-адреса',
        'интернет, сеть, имена и адреса клиентов',
        'клиенты Wi-Fi',
        'ретрансляторы Wi-Fi системы',
        'сетевые порты',
        'накопители и память',
        'mndw и плагины',
        'состояние устройства',
      ]);
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });
});

describe('CapabilityReview events outside a service backend', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('keeps the raw events capability for an exec backend and shows no events section', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      review: {kind: 'exec'},
      capabilities: ['events:wan'],
      backend: {routes: {}},
    });

    expect(target.querySelector('.mndw-cap__events')).toBeNull();
    expect(target.textContent).toContain('events:wan');

    void unmount(component);
  });

  it('keeps the raw events capability when there is no backend', () => {
    const {component, target} = mountReview({...baseEntry, capabilities: ['events:wan']});

    expect(target.querySelector('.mndw-cap__events')).toBeNull();
    expect(target.textContent).toContain('events:wan');

    void unmount(component);
  });

  it.each(['embedded-lua', 'native-guest'] as const)(
    'shows event groups for a %s service and hides the raw capability',
    (runtime) => {
      const {component, target} = review(['events:wifi,auth'], runtime);

      expect(target.querySelector('.mndw-cap__events')).not.toBeNull();
      expect(eventLines(target)).toEqual([
        'logins: user names and IP addresses',
        'Wi-Fi clients',
      ]);
      expect(target.textContent).not.toContain('events:wifi,auth');

      void unmount(component);
    },
  );
});

describe('CapabilityReview origin', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  const origin = {
    keyId: '0123456789abcdef',
    authorId: 'a-7k2m9x',
    sha256: 'a'.repeat(64),
  };
  const originLine = (target: HTMLElement): string | undefined =>
    target.querySelector('.mndw-cap__origin')?.textContent?.trim();

  it('shows the repository origin and stored author for a registry entry', () => {
    const {component, target} = mountReview({
      ...baseEntry,
      source: 'registry',
      origin: {...origin, authorName: 'Alpha Team'},
    });

    expect(originLine(target)).toBe('From the plugin repository. Author: Alpha Team.');

    void unmount(component);
  });

  it('shows the repository origin without an author when no author name is stored', () => {
    const {component, target} = mountReview({...baseEntry, source: 'registry', origin});

    expect(originLine(target)).toBe('From the plugin repository.');

    void unmount(component);
  });

  it('shows no origin line for an upload', () => {
    const {component, target} = mountReview(baseEntry);

    expect(originLine(target)).toBeUndefined();
    expect(target.textContent).not.toContain('From the plugin repository');

    void unmount(component);
  });

  it.each([
    ['\u202EAlpha\u202C \u0000\u0007\u2066Team\u2069\u200F', 'From the plugin repository. Author: Alpha Team.'],
    ['\u202E\u0000\u2066', 'From the plugin repository.'],
  ])('strips control and bidi characters from the author name %j', (authorName, expected) => {
    const {component, target} = mountReview({
      ...baseEntry,
      source: 'registry',
      origin: {...origin, authorName},
    });

    expect(originLine(target)).toBe(expected);

    void unmount(component);
  });
});
