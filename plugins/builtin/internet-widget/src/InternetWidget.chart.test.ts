import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTestRci} from '@mndw/sdk/testing';
import rrdDev3811 from './fixtures/rrd.dev3811.json';
import {type Harness, cleanupHarnesses, createHarness, fixtureReplies, flush} from './fixtures/widget-harness.js';

const GIGABIT = 'GigabitEthernet1';
const WIFI = 'WifiMaster0/WifiStation0';
const MOBILE = 'MwsMobile10';
const TICK_MS = 3000;

type Rrd = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

const rrd = rrdDev3811.interfaces as Rrd;

interface ChartElement extends HTMLElement {
  series: readonly {id: string; data: readonly {time: number; value: number}[]}[];
  domain: {start: number; end: number} | undefined;
}

function card(harness: Harness, id: string): HTMLElement {
  const found = harness.target.querySelector<HTMLElement>(`.connection-card[data-connection-id="${id}"]`);

  if (found === null) {
    throw new Error(`no card for ${id}`);
  }

  return found;
}

function chartOf(harness: Harness, id: string): ChartElement | null {
  return card(harness, id).querySelector<ChartElement>('mndw-line-chart');
}

function problemOf(harness: Harness, id: string): HTMLElement | null {
  return card(harness, id).querySelector<HTMLElement>('.connection-chart__problem');
}

function chartButton(harness: Harness, id: string): HTMLElement {
  const found = card(harness, id).querySelector<HTMLElement>('.connection-card__chart-toggle');

  if (found === null) {
    throw new Error(`no chart button for ${id}`);
  }

  return found;
}

function trafficNames(harness: Harness, from = 0): string[] {
  return harness.rci.queries
    .slice(from)
    .filter((query) =>
      query.path === 'show.interface.rrd' && (query.data as {attribute: string}).attribute === 'txspeed'
    )
    .map((query) => (query.data as {name: string}).name);
}

function clockReads(harness: Harness): number {
  return harness.rci.queries.filter((query) => query.path === 'show.clock.date').length;
}

async function mountAt(options: {stored?: string; rci?: Harness['rci']} = {}): Promise<Harness> {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));

  const harness = createHarness(fixtureReplies(Date.now()), options.rci === undefined ? {} : {rci: options.rci});

  if (options.stored !== undefined) {
    await harness.context.storage.instance.set('connections', options.stored);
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

describe('InternetWidget traffic chart', () => {
  it('reads traffic and frames the chart from its first projected sample', async () => {
    const harness = await mountAt();

    expect(harness.rci.requests).toHaveLength(1);
    expect(trafficNames(harness)).toEqual([WIFI, GIGABIT, MOBILE]);

    const wifi = chartOf(harness, WIFI);
    const deviceTime = new Date(2026, 11, 20, 14, 20, 18, 391).getTime();

    expect(wifi?.hasAttribute('frame')).toBe(true);
    expect(wifi?.hasAttribute('value-ticks')).toBe(false);
    expect(wifi?.series.map((series) => series.id)).toEqual(['tx', 'rx']);
    expect(wifi?.series[0]?.data).toHaveLength(64);
    expect(wifi?.domain).toEqual({start: deviceTime - 189_000, end: deviceTime});
    expect(Math.max(...(wifi?.series[1]?.data ?? []).map((point) => point.value))).toBe(10_912);
    expect(Math.max(...(chartOf(harness, GIGABIT)?.series[0]?.data ?? []).map((point) => point.value))).toBe(0);
    // One anchor for the read: the cable interface's newest bucket began 1.9 s before the Wi-Fi one, and its chart
    // ends there, not at the device time.
    expect(chartOf(harness, GIGABIT)?.domain?.end).toBe(deviceTime - 1900);
  });

  it('shows the caption in the card of the failing interface only', async () => {
    const rci = createTestRci({
      'show.interface.rrd': (query) => {
        const {name, attribute} = query.data as {name: string; attribute: string};

        return name === GIGABIT
          ? {status: [{status: 'error', code: '1', message: 'no such interface'}]}
          : rrd[name]?.[attribute] as object;
      },
      'show.clock.date': rrdDev3811.clock,
    });
    const harness = await mountAt({rci});

    expect(problemOf(harness, GIGABIT)?.textContent?.trim()).toBe(
      'Could not read traffic of this connection from the device',
    );
    expect(chartOf(harness, GIGABIT)).toBeNull();
    expect(problemOf(harness, WIFI)).toBeNull();
    expect(problemOf(harness, MOBILE)).toBeNull();
    expect(chartOf(harness, WIFI)?.series[0]?.data).toHaveLength(64);
    expect(chartOf(harness, MOBILE)).not.toBeNull();
  });

  it('keeps the last charts and shows one notice when the traffic request does not come back, then recovers', async () => {
    let failing = false;
    const rci = createTestRci({
      'show.interface.rrd': (query) => {
        if (failing) {
          return new Error('Failed to fetch');
        }

        const {name, attribute} = query.data as {name: string; attribute: string};

        return rrd[name]?.[attribute] as object;
      },
      'show.clock.date': rrdDev3811.clock,
    });
    const harness = await mountAt({rci});
    const before = chartOf(harness, WIFI)?.series;

    expect(before?.[0]?.data).toHaveLength(64);
    expect(harness.target.querySelector('.internet-widget__stale')).toBeNull();

    failing = true;

    await tick();

    // The snapshot read worked, the traffic read did not: the same single notice as for a failed snapshot read.
    expect(harness.target.querySelectorAll('mndw-status-notice.internet-widget__stale')).toHaveLength(1);
    expect(harness.target.querySelector('.connection-chart__problem')).toBeNull();
    expect([WIFI, GIGABIT, MOBILE].map((id) => chartOf(harness, id) !== null)).toEqual([true, true, true]);
    expect(chartOf(harness, WIFI)?.series[0]?.data).toHaveLength(64);
    expect(harness.target.querySelectorAll('.connection-card')).toHaveLength(3);

    failing = false;

    await tick();

    expect(harness.target.querySelector('.internet-widget__stale')).toBeNull();
    expect(harness.target.querySelector('.connection-chart__problem')).toBeNull();
    expect([WIFI, GIGABIT, MOBILE].map((id) => chartOf(harness, id)?.series[0]?.data.length)).toEqual([64, 64, 64]);
  });

  it('stores the hide and the show of a chart per connection, and keeps the other flag and entries', async () => {
    const harness = await mountAt({stored: JSON.stringify({[MOBILE]: {chart: true, details: true}})});

    expect(chartButton(harness, WIFI).getAttribute('variant')).toBe('raised');
    chartButton(harness, WIFI).click();
    await flush();

    expect(chartOf(harness, WIFI)).toBeNull();
    expect(chartButton(harness, WIFI).getAttribute('aria-pressed')).toBe('false');
    expect(chartButton(harness, GIGABIT).getAttribute('aria-pressed')).toBe('true');
    expect(JSON.parse(await harness.context.storage.instance.get('connections') ?? 'null')).toEqual({
      [MOBILE]: {chart: true, details: true},
      [WIFI]: {chart: false, details: false},
    });

    chartButton(harness, WIFI).click();
    await flush();

    expect(chartButton(harness, WIFI).getAttribute('aria-pressed')).toBe('true');
    expect(JSON.parse(await harness.context.storage.instance.get('connections') ?? 'null')[WIFI]).toEqual({
      chart: true,
      details: false,
    });
  });

  it('asks nothing for a hidden chart, and reads a chart again at once when it is shown', async () => {
    const harness = await mountAt({stored: JSON.stringify({[GIGABIT]: {chart: false, details: false}})});

    expect(trafficNames(harness)).toEqual([WIFI, MOBILE]);
    expect(chartOf(harness, GIGABIT)).toBeNull();

    const before = harness.rci.queries.length;

    await tick();
    expect(trafficNames(harness, before)).toEqual([WIFI, MOBILE]);

    const requestsBefore = harness.rci.requests.length;

    chartButton(harness, GIGABIT).click();
    await flush();

    expect(harness.rci.requests).toHaveLength(requestsBefore + 1);
    expect(trafficNames(harness, harness.rci.queries.length - 7)).toEqual([WIFI, GIGABIT, MOBILE]);
    expect(chartOf(harness, GIGABIT)?.series[0]?.data).toHaveLength(64);

    // Hidden again: it drops out of the next tick.
    chartButton(harness, WIFI).click();
    await flush();

    const afterHide = harness.rci.queries.length;

    await tick();
    expect(trafficNames(harness, afterHide)).toEqual([GIGABIT, MOBILE]);
  });

  it('sends no traffic query at all while every chart is hidden', async () => {
    const hidden = {chart: false, details: false};
    const harness = await mountAt({stored: JSON.stringify({[WIFI]: hidden, [GIGABIT]: hidden, [MOBILE]: hidden})});

    await tick();
    await tick();

    expect(harness.rci.requests).toHaveLength(0);
    expect(harness.refresh.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(harness.target.querySelector('mndw-line-chart')).toBeNull();
  });

  it('does not read a hidden chart even once before the stored choice is known', async () => {
    vi.useFakeTimers();

    const harness = createHarness(fixtureReplies(Date.now()));
    const stored = harness.context.storage.instance;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hidden = JSON.stringify({[WIFI]: {chart: false, details: false}});

    (stored as {get: typeof stored.get}).get = async () => {
      await gate;

      return hidden;
    };

    harness.mount();
    await flush();

    expect(harness.rci.requests).toHaveLength(0);
    expect(harness.refresh).not.toHaveBeenCalled();

    release();
    await flush();

    expect(trafficNames(harness)).toEqual([GIGABIT, MOBILE]);
  });

  it('starts the snapshot read and the traffic read in the same step, as one request', async () => {
    const harness = await mountAt();
    const refreshes = harness.refresh.mock.calls.length;
    const requests = harness.rci.requests.length;

    vi.advanceTimersByTime(TICK_MS);

    // No await: both were started by the tick itself, before anything could run in between.
    expect(harness.refresh.mock.calls.length).toBe(refreshes + 1);
    expect(harness.rci.requests.length).toBe(requests + 1);

    await flush();

    const request = harness.rci.requests.at(-1);

    expect(Array.isArray(request?.query)).toBe(true);
    expect(request?.query).toHaveLength(6);
    expect(harness.refresh.mock.calls.at(-1)?.[0]).toMatchObject({maxAgeMs: 2500});
  });

  it('does not start another tick while the previous one is still running', async () => {
    const harness = await mountAt();

    harness.setRefreshHandler(() => new Promise(() => {}));
    await tick();

    const refreshes = harness.refresh.mock.calls.length;
    const requests = harness.rci.requests.length;

    await tick();
    await tick();

    expect(harness.refresh.mock.calls.length).toBe(refreshes);
    expect(harness.rci.requests.length).toBe(requests);
  });

  it('joins the device clock to the batch once per thirty seconds', async () => {
    const harness = await mountAt();

    expect(clockReads(harness)).toBe(1);
    expect(harness.rci.requests[0]?.query).toHaveLength(7);

    for (let step = 1; step <= 9; step += 1) {
      await tick();
    }

    // 27 s after the first read: not yet.
    expect(clockReads(harness)).toBe(1);

    await tick();
    expect(clockReads(harness)).toBe(2);
    expect(harness.rci.requests.at(-1)?.query).toHaveLength(7);

    for (let step = 1; step <= 9; step += 1) {
      await tick();
    }

    expect(clockReads(harness)).toBe(2);

    await tick();
    expect(clockReads(harness)).toBe(3);
  });

  it('asks for the clock again at the next tick when its reply could not be used', async () => {
    let usable = false;
    const rci = createTestRci({
      'show.interface.rrd': (query) => {
        const {name, attribute} = query.data as {name: string; attribute: string};

        return rrd[name]?.[attribute] as object;
      },
      'show.clock.date': () => usable ? rrdDev3811.clock : {year: 2026},
    });
    const harness = await mountAt({rci});

    expect(clockReads(harness)).toBe(1);
    expect(chartOf(harness, WIFI)?.series[0]?.data ?? []).toHaveLength(0);

    usable = true;

    await tick();

    expect(clockReads(harness)).toBe(2);
    expect(chartOf(harness, WIFI)?.series[0]?.data).toHaveLength(64);
  });
});
