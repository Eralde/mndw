import {describe, expect, it} from 'vitest';
import rrdDev3811 from '../fixtures/rrd.dev3811.json';
import {toTxRxChartData} from '../utils/chart-data.utils.js';
import {createTrafficRead} from './traffic.js';

const GIGABIT = 'GigabitEthernet1';
const WIFI = 'WifiMaster0/WifiStation0';
const MOBILE = 'MwsMobile10';
const NAMES = [GIGABIT, WIFI, MOBILE];

type Rrd = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

const rrd = rrdDev3811.interfaces as Rrd;

// The replies of the batch in the order of its queries: every tx, every rx, then the clock if it was asked.
function repliesFor(
  names: readonly string[],
  override: (name: string, attribute: 'txspeed' | 'rxspeed') => unknown = (name, attribute) => rrd[name]?.[attribute],
  withClock = false,
): unknown[] {
  const replies = [
    ...names.map((name) => override(name, 'txspeed')),
    ...names.map((name) => override(name, 'rxspeed')),
  ];

  return withClock ? [...replies, rrdDev3811.clock] : replies;
}

describe('createTrafficRead', () => {
  it('asks the transmit and the receive speed of every interface in one batch, then the clock', () => {
    const read = createTrafficRead(NAMES, {withClock: true});

    expect(read.queries).toEqual([
      ...NAMES.map((name) => ({path: 'show.interface.rrd', data: {name, detail: 0, attribute: 'txspeed'}})),
      ...NAMES.map((name) => ({path: 'show.interface.rrd', data: {name, detail: 0, attribute: 'rxspeed'}})),
      {path: 'show.clock.date'},
    ]);
  });

  it('leaves the clock out unless it is asked for', () => {
    const read = createTrafficRead(NAMES, {withClock: false});

    expect(read.queries).toHaveLength(6);
    expect(read.queries.some((query) => query.path === 'show.clock.date')).toBe(false);
    expect(read.parse(repliesFor(NAMES)).clock).toBeNull();
  });

  it('asks an interface once however many times it is named', () => {
    expect(createTrafficRead([WIFI, WIFI], {withClock: false}).queries).toHaveLength(2);
  });

  it('parses the replies of three interfaces', () => {
    const result = createTrafficRead(NAMES, {withClock: true}).parse(repliesFor(NAMES, undefined, true));

    expect([...result.traffic.keys()]).toEqual(NAMES);
    expect(result.problems.size).toBe(0);
    expect(result.traffic.get(WIFI)?.tx).toHaveLength(64);
    expect(Math.max(...(result.traffic.get(WIFI)?.rx ?? []).map((tick) => Number(tick.v)))).toBe(10_912);
    expect(Math.max(...(result.traffic.get(GIGABIT)?.tx ?? []).map((tick) => Number(tick.v)))).toBe(0);
  });

  it('keeps the problem of one interface to that interface', () => {
    const failing = {status: [{status: 'error', code: '1', message: 'no such interface'}]};
    const replies = repliesFor(
      NAMES,
      (name, attribute) => name === GIGABIT && attribute === 'rxspeed' ? failing : rrd[name]?.[attribute],
    );
    const result = createTrafficRead(NAMES, {withClock: false}).parse(replies);

    expect([...result.problems]).toEqual([[GIGABIT, 'device-error']]);
    expect([...result.traffic.keys()]).toEqual([WIFI, MOBILE]);
  });

  it('reports an interface that got no reply, and one whose reply is not a record', () => {
    const replies = repliesFor(
      NAMES,
      (name, attribute) => {
        if (name === GIGABIT) {
          return undefined;
        }

        return name === MOBILE ? 'garbage' : rrd[name]?.[attribute];
      },
    );
    const result = createTrafficRead(NAMES, {withClock: false}).parse(replies);

    expect([...result.problems]).toEqual([[GIGABIT, 'no-reply'], [MOBILE, 'unrecognized']]);
    expect([...result.traffic.keys()]).toEqual([WIFI]);
  });

  it('reads no interface as a problem when there are fewer replies than queries', () => {
    const result = createTrafficRead(NAMES, {withClock: true}).parse([]);

    expect([...result.problems.keys()]).toEqual(NAMES);
    expect(result.clock).toBeNull();
  });

  it('anchors the device time to the newest tick of the same read', () => {
    const {clock} = createTrafficRead(NAMES, {withClock: true}).parse(repliesFor(NAMES, undefined, true));

    expect(clock?.deviceTime).toEqual(new Date(2026, 11, 20, 14, 20, 18, 391));
    expect(clock?.rrdTimestamp).toBe(10_484.9);
  });

  it('gives no clock when its reply is unusable or no interface has ticks', () => {
    const read = createTrafficRead(NAMES, {withClock: true});

    expect(read.parse([...repliesFor(NAMES), {year: 2026}]).clock).toBeNull();
    expect(read.parse([...repliesFor(NAMES), {status: [{status: 'error'}]}]).clock).toBeNull();
    expect(read.parse(repliesFor(NAMES, () => ({data: []}), true)).clock).toBeNull();
  });

  it('gives the chart the projected data of the reply', () => {
    const {traffic, clock} = createTrafficRead(NAMES, {withClock: true}).parse(repliesFor(NAMES, undefined, true));
    const wifi = traffic.get(WIFI);
    const gigabit = traffic.get(GIGABIT);
    const deviceTime = clock?.deviceTime.getTime() ?? 0;

    expect(wifi).toBeDefined();
    expect(gigabit).toBeDefined();

    const wifiChart = toTxRxChartData(wifi?.tx ?? [], wifi?.rx ?? [], clock?.deviceTime ?? null, clock?.rrdTimestamp);
    const gigabitChart = toTxRxChartData(
      gigabit?.tx ?? [],
      gigabit?.rx ?? [],
      clock?.deviceTime ?? null,
      clock?.rrdTimestamp,
    );
    const newest = (data: readonly {time: number; value: number}[]): {time: number; value: number} | undefined =>
      [...data].sort((left, right) => right.time - left.time)[0];

    expect(wifiChart.series.map((series) => series.id)).toEqual(['tx', 'rx']);
    expect(wifiChart.series[0]?.data).toHaveLength(64);
    // The wifi interface has the newest tick of the read: it is drawn at the device time.
    expect(newest(wifiChart.series[0]?.data ?? [])).toEqual({time: deviceTime, value: 285});
    expect(wifiChart.domain).toEqual({start: deviceTime - 189_000, end: deviceTime});
    // The cable interface's newest bucket began 1.9 s before: its chart ends there, not at the device time.
    expect(gigabitChart.domain?.end).toBe(deviceTime - 1900);
  });
});
