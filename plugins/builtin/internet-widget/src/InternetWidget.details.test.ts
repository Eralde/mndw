import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTestRci} from '@mndw/sdk/testing';
import nameServerDev3811 from './fixtures/name-server.dev3811.json';
import routeDev3811 from './fixtures/route.dev3811.json';
import statDev3811 from './fixtures/stat.dev3811.json';
import {type Harness, cleanupHarnesses, createHarness, fixtureReplies, flush} from './fixtures/widget-harness.js';
import rrdDev3811 from './fixtures/rrd.dev3811.json';
import {SETTINGS_KEY} from './model/settings.js';

const GIGABIT = 'GigabitEthernet1';
const WIFI = 'WifiMaster0/WifiStation0';
const MOBILE = 'MwsMobile10';
const TICK_MS = 3000;
const SHOWN = {chart: true, details: true};
const NO_CHART = {chart: false, details: true};
const HIDDEN = {chart: false, details: false};

function card(harness: Harness, id: string): HTMLElement {
  const found = harness.target.querySelector<HTMLElement>(`.connection-card[data-connection-id="${id}"]`);

  if (found === null) {
    throw new Error(`no card for ${id}`);
  }

  return found;
}

function columnsOf(harness: Harness, id: string): string | undefined {
  const grid = card(harness, id).querySelector<HTMLElement>('.details-grid');

  return grid?.dataset.columns;
}

function detailsButton(harness: Harness, id: string): HTMLElement {
  const found = card(harness, id).querySelector<HTMLElement>('.connection-card__details-toggle');

  if (found === null) {
    throw new Error(`no details button for ${id}`);
  }

  return found;
}

function detailValues(harness: Harness, id: string): Record<string, string> {
  const rows = card(harness, id).querySelectorAll<HTMLElement>('.details-grid__item');

  return Object.fromEntries(
    [...rows].map((row) => [row.dataset.detailId ?? '', row.querySelector('dd')?.textContent?.trim() ?? '']),
  );
}

function pathsOf(harness: Harness, from = 0): string[] {
  return harness.rci.queries.slice(from).map((query) => query.path);
}

function statNames(harness: Harness, from = 0): string[] {
  return harness.rci.queries
    .slice(from)
    .filter((query) => query.path === 'show.interface.stat')
    .map((query) => (query.data as {name: string}).name);
}

function count(harness: Harness, path: string, from = 0): number {
  return pathsOf(harness, from).filter((candidate) => candidate === path).length;
}

async function mountAt(options: {stored?: Record<string, unknown>; rci?: Harness['rci']} = {}): Promise<Harness> {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));

  const harness = createHarness(fixtureReplies(Date.now()), options.rci === undefined ? {} : {rci: options.rci});

  if (options.stored !== undefined) {
    await harness.context.storage.instance.set('connections', JSON.stringify(options.stored));
  }

  harness.mount();
  await flush();

  return harness;
}

async function tick(): Promise<void> {
  vi.advanceTimersByTime(TICK_MS);
  await flush();
}

afterEach(() => {
  cleanupHarnesses();
  vi.useRealTimers();
});

describe('InternetWidget details block', () => {
  it('shows the rows of each connection from the fixtures once its details are shown', async () => {
    const harness = await mountAt({stored: {[WIFI]: NO_CHART, [GIGABIT]: NO_CHART, [MOBILE]: NO_CHART}});

    expect(detailValues(harness, WIFI)).toEqual({
      'network': 'dev',
      'access-point': 'aa:bb:cc:00:00:02',
      'channel': '3',
      'width': '20 MHz',
      'rate': '200 Mbps',
      'standard': '802.11n',
      'signal': '-14 dBm',
      'ip': '192.168.2.19',
      'mask': '255.255.255.0',
      'gateway': '192.168.2.1',
      'dns': '192.168.2.1',
      'mac': 'aa:bb:cc:00:00:03',
      'rx-bytes': '1.6 MB',
      'tx-bytes': '1.4 MB',
      'rx-speed': '1.3 Kb/s',
      'tx-speed': '1.5 Kb/s',
    });
    expect(detailValues(harness, GIGABIT)).toEqual({
      'port': '0',
      'mac': 'aa:bb:cc:00:00:01',
      'rx-bytes': '0 B',
      'tx-bytes': '0 B',
      'rx-speed': '0 b/s',
      'tx-speed': '0 b/s',
    });
    expect(detailValues(harness, MOBILE)).toEqual({
      'modem': 'EG060V-EAAA',
      'sim': 'Not inserted',
      'connection-state': 'Initializing',
      'mac': 'aa:bb:cc:00:00:04',
      'rx-bytes': '4.4 kB',
      'tx-bytes': '488 B',
      'rx-speed': '0 b/s',
      'tx-speed': '0 b/s',
    });
    expect(card(harness, WIFI).querySelector('.details-grid__label')?.textContent?.trim()).toBe('Network');
    expect(harness.target.textContent).not.toContain('REDACTED');
  });

  it('saves the details column choice from tile settings and applies it to the details grid', async () => {
    const harness = await mountAt({stored: {[WIFI]: NO_CHART}});

    expect(columnsOf(harness, WIFI)).toBe('1');

    harness.fixture.tile.click('settings');
    await flush();

    const layer = harness.fixture.overlay.layers[0];

    if (layer === undefined) {
      throw new Error('settings modal not rendered');
    }

    expect(layer.options.title).toBe('Internet settings');

    const detailsField = layer.contentElement.querySelector('mndw-field');
    const detailsLabel = detailsField?.querySelector('label');
    const radioGroup = detailsField?.querySelector('mndw-radio-group');
    const askBeforeTurningOff = layer.contentElement.querySelector<HTMLElement & {checked: boolean}>(
      'mndw-checkbox',
    );

    expect(detailsLabel?.firstChild?.textContent?.trim()).toBe('Connection details');
    expect(detailsLabel?.hidden).toBe(false);
    expect(detailsLabel?.htmlFor).toBe(radioGroup?.id);
    expect(layer.contentElement.querySelector('mndw-radio[value="1"]')?.textContent?.trim()).toBe('In one column');
    expect(layer.contentElement.querySelector('mndw-radio[value="2"]')?.textContent?.trim()).toBe('In two columns');
    expect(askBeforeTurningOff?.checked).toBe(true);
    expect(askBeforeTurningOff?.textContent?.trim()).toBe('Ask before turning a connection off');

    layer.contentElement.querySelector<HTMLElement>('mndw-radio[value="2"]')?.click();
    await flush();

    expect(columnsOf(harness, WIFI)).toBe('2');
    await expect(harness.context.storage.instance.get(SETTINGS_KEY)).resolves.toBe(
      '{"detailsColumns":2,"askBeforeTurningOff":true}',
    );

    askBeforeTurningOff?.click();
    await flush();

    expect(askBeforeTurningOff?.checked).toBe(false);
    await expect(harness.context.storage.instance.get(SETTINGS_KEY)).resolves.toBe(
      '{"detailsColumns":2,"askBeforeTurningOff":false}',
    );

    layer.contentElement.querySelector<HTMLElement>('mndw-radio[value="1"]')?.click();
    await flush();

    expect(columnsOf(harness, WIFI)).toBe('1');
    await expect(harness.context.storage.instance.get(SETTINGS_KEY)).resolves.toBe(
      '{"detailsColumns":1,"askBeforeTurningOff":false}',
    );
  });

  it('asks nothing about counters, routes or name servers while every details block is hidden', async () => {
    const harness = await mountAt();

    expect(detailsButton(harness, WIFI).getAttribute('variant')).toBe('raised');
    await tick();
    await tick();

    expect(harness.rci.requests.length).toBeGreaterThanOrEqual(3);
    expect(pathsOf(harness).filter((path) => /^show\.(interface\.stat|ip\.)/.test(path))).toEqual([]);
    expect(harness.target.querySelector('.details-grid')).toBeNull();
    expect(detailsButton(harness, WIFI).getAttribute('aria-pressed')).toBe('false');
  });

  it('reads at once when a block is shown, then every tick, and stores the choice beside the chart flag', async () => {
    const harness = await mountAt();
    const before = harness.rci.queries.length;

    detailsButton(harness, MOBILE).click();
    await flush();

    expect(statNames(harness, before)).toEqual([MOBILE]);
    expect(count(harness, 'show.ip.route', before)).toBe(1);
    expect(count(harness, 'show.ip.name-server', before)).toBe(1);
    expect(detailsButton(harness, MOBILE).getAttribute('aria-pressed')).toBe('true');
    expect(detailValues(harness, MOBILE)['rx-bytes']).toBe('4.4 kB');
    expect(JSON.parse(await harness.context.storage.instance.get('connections') ?? 'null')).toEqual({
      [MOBILE]: {chart: true, details: true},
    });

    const afterShow = harness.rci.queries.length;

    await tick();
    expect(statNames(harness, afterShow)).toEqual([MOBILE]);
  });

  it('asks the counters of the shown connections only, and the routes and name servers once', async () => {
    const harness = await mountAt({stored: {[WIFI]: SHOWN, [MOBILE]: SHOWN}});
    const before = harness.rci.queries.length;

    await tick();

    expect(statNames(harness, before)).toEqual([WIFI, MOBILE]);
    expect(count(harness, 'show.ip.route', before)).toBe(1);
    expect(count(harness, 'show.ip.name-server', before)).toBe(1);
    expect(card(harness, GIGABIT).querySelector('.details-grid')).toBeNull();
  });

  it('drops a hidden block from the next tick, and the routes and name servers with the last one', async () => {
    const harness = await mountAt({stored: {[WIFI]: SHOWN, [MOBILE]: SHOWN}});

    detailsButton(harness, WIFI).click();
    await flush();

    const afterFirstHide = harness.rci.queries.length;

    await tick();
    expect(statNames(harness, afterFirstHide)).toEqual([MOBILE]);
    expect(count(harness, 'show.ip.route', afterFirstHide)).toBe(1);
    expect(card(harness, WIFI).querySelector('.details-grid')).toBeNull();

    detailsButton(harness, MOBILE).click();
    await flush();

    const afterLastHide = harness.rci.queries.length;

    await tick();
    expect(pathsOf(harness, afterLastHide).filter((path) => /^show\.(interface\.stat|ip\.)/.test(path))).toEqual([]);
  });

  it('sends one request per tick with the snapshot, every chart and every details block shown', async () => {
    const harness = await mountAt({stored: {[WIFI]: SHOWN, [GIGABIT]: SHOWN, [MOBILE]: SHOWN}});

    expect(harness.rci.requests).toHaveLength(1);
    // Six traffic reads, the clock, three counters, the routes and the name servers.
    expect(harness.rci.requests[0]?.query).toHaveLength(12);

    const refreshes = harness.refresh.mock.calls.length;
    const requests = harness.rci.requests.length;

    vi.advanceTimersByTime(TICK_MS);

    // No await: the tick itself started both, before anything could run in between.
    expect(harness.refresh.mock.calls.length).toBe(refreshes + 1);
    expect(harness.rci.requests.length).toBe(requests + 1);

    await flush();

    expect(harness.rci.requests.at(-1)?.query).toHaveLength(11);
    expect(detailValues(harness, WIFI).gateway).toBe('192.168.2.1');
    expect(card(harness, WIFI).querySelector('mndw-line-chart')).not.toBeNull();
  });

  it('keeps the other cards and the chart when the counters of one connection do not come back usable', async () => {
    const rci = createTestRci({
      'show.interface.stat': (query) => {
        const {name} = query.data as {name: string};

        return name === GIGABIT
          ? {status: [{status: 'error', code: '1', message: 'no such interface'}]}
          : (statDev3811 as Readonly<Record<string, object>>)[name];
      },
      'show.ip.route': routeDev3811,
      'show.ip.name-server': nameServerDev3811,
      'show.interface.rrd': (query) => {
        const {name, attribute} = query.data as {name: string; attribute: string};

        return (rrdDev3811.interfaces as Record<string, Record<string, object>>)[name]?.[attribute];
      },
      'show.clock.date': rrdDev3811.clock,
    });
    const harness = await mountAt({rci, stored: {[WIFI]: SHOWN, [GIGABIT]: SHOWN}});

    expect(detailValues(harness, GIGABIT)).toEqual({port: '0', mac: 'aa:bb:cc:00:00:01'});
    expect(detailValues(harness, WIFI)['rx-bytes']).toBe('1.6 MB');
    expect(card(harness, GIGABIT).querySelector('mndw-line-chart')).not.toBeNull();
    expect(harness.target.querySelector('.internet-widget__stale')).toBeNull();
  });

  it('keeps the last rows and shows the one notice when the request does not come back, then recovers', async () => {
    let failing = false;
    const rci = createTestRci({
      'show.interface.stat': (query) => {
        if (failing) {
          return new Error('Failed to fetch');
        }

        const {name} = query.data as {name: string};

        return (statDev3811 as Readonly<Record<string, object>>)[name];
      },
      'show.ip.route': routeDev3811,
      'show.ip.name-server': nameServerDev3811,
    });
    const harness = await mountAt({rci, stored: {[WIFI]: NO_CHART, [GIGABIT]: HIDDEN, [MOBILE]: HIDDEN}});

    failing = true;

    await tick();

    expect(harness.target.querySelectorAll('mndw-status-notice.internet-widget__stale')).toHaveLength(1);
    expect(detailValues(harness, WIFI)['rx-bytes']).toBe('1.6 MB');
    expect(detailValues(harness, WIFI).gateway).toBe('192.168.2.1');

    failing = false;

    await tick();

    expect(harness.target.querySelector('.internet-widget__stale')).toBeNull();
  });

  it('does not read a hidden block even once before the stored choice is known', async () => {
    vi.useFakeTimers();

    const harness = createHarness(fixtureReplies(Date.now()));
    const stored = harness.context.storage.instance;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    (stored as {get: typeof stored.get}).get = async () => {
      await gate;

      return JSON.stringify({[WIFI]: HIDDEN, [GIGABIT]: HIDDEN, [MOBILE]: HIDDEN});
    };

    harness.mount();
    await flush();
    release();
    await flush();

    expect(harness.rci.requests).toHaveLength(0);
  });
});
