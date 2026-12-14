import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {type BandLoadResult, assessNodeLoad} from '../domain/mws/airtime-load';
import {loadFixture} from '../fixtures/load';
import {type ControllerWifiChart, parseControllerTelemetry} from './controller-telemetry';

type RawFixture = readonly unknown[];

const CHART_PATH = ['interface', 'channel-utilization', 'chart'] as const;

function valueAt(value: unknown, path: readonly string[]): unknown {
  let current = value;

  for (const key of path) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) {
      return undefined;
    }

    current = (current as Record<string, unknown>)[key];
  }

  return current;
}

function part(fixture: RawFixture, index: number, path: readonly string[]): unknown {
  return valueAt(fixture[index], ['show', ...path]);
}

function parseCapture(
  fixture: RawFixture,
  charts: readonly ControllerWifiChart[],
  minuteCharts: readonly ControllerWifiChart[],
) {
  return parseControllerTelemetry(
    part(fixture, 0, ['system']),
    part(fixture, 1, ['system', 'rrd', 'cpu']),
    part(fixture, 2, ['system', 'rrd', 'memory']),
    charts,
    minuteCharts,
    1_000_000,
  );
}

function controllerCapture(fixture: RawFixture) {
  return parseCapture(
    fixture,
    [
      {interface: 'WifiMaster0', chart: part(fixture, 3, CHART_PATH)},
      {interface: 'WifiMaster1', chart: part(fixture, 4, CHART_PATH)},
    ],
    [
      {interface: 'WifiMaster0', chart: part(fixture, 5, CHART_PATH)},
      {interface: 'WifiMaster1', chart: part(fixture, 6, CHART_PATH)},
    ],
  );
}

function expectData(result: BandLoadResult): void {
  expect(result.kind).toBe('data');

  if (result.kind === 'data') {
    expect(result.coverage).toBeGreaterThanOrEqual(0.95);
  }
}

describe('channel-utilization fixtures', () => {
  it.each(['long-running', 'after-reboot', 'missing-radio', 'controller', 'ten-minutes'] as const)(
    'keeps the %s capture byte-identical in both fixture folders',
    (name) => {
      const file = `channel-utilization-${name}.json`;
      const pageCopy = readFileSync(resolve(process.cwd(), 'src', 'fixtures', file));
      const backendCopy = readFileSync(resolve(process.cwd(), 'backend', 'internal', 'telemetry', 'testdata', file));

      expect(pageCopy.equals(backendCopy)).toBe(true);
    },
  );

  it('assesses the controller capture over the short and long intervals', () => {
    const telemetry = controllerCapture(loadFixture<RawFixture>('channel-utilization-controller.json'));
    const history = telemetry?.telemetry.airtime;

    expect(history?.uptime).toBe(30202);

    for (const intervalMinutes of [3, 15]) {
      const result = assessNodeLoad(history, {threshold: 70, intervalMinutes});

      expectData(result.wifi24);
      expectData(result.wifi5);
      expect(result.worst).toEqual(result.wifi24);
      expect(result.highlighted).toBe(false);
    }
  });

  it('drops the after-reboot padding before it reaches the strip or the history', () => {
    const telemetry = controllerCapture(loadFixture<RawFixture>('channel-utilization-after-reboot.json'));
    const history = telemetry?.telemetry.airtime;

    expect(telemetry?.telemetry.wifi24.values).toHaveLength(26);
    expect(telemetry?.telemetry.wifi24.values).not.toContain(0);
    expect(history?.wifi24.seconds).toHaveLength(26);
    expect(history?.wifi24.seconds[0]).toEqual({start: 38, load: 15});
    expect(history?.wifi24.minutes).toHaveLength(2);

    const result = assessNodeLoad(history, {threshold: 70, intervalMinutes: 3});

    expect(result.wifi24.kind).toBe('too-little');
    expect(result.worst.kind).toBe('too-little');
    expect(result.highlighted).toBe(false);
  });

  it('tells data at 5 and 10 minutes apart from too little at 15 after a reboot', () => {
    const telemetry = controllerCapture(loadFixture<RawFixture>('channel-utilization-ten-minutes.json'));
    const history = telemetry?.telemetry.airtime;

    expect(history?.uptime).toBe(619);

    for (
      const {intervalMinutes, kind} of [
        {intervalMinutes: 5, kind: 'data'},
        {intervalMinutes: 10, kind: 'data'},
        {intervalMinutes: 15, kind: 'too-little'},
      ] as const
    ) {
      const result = assessNodeLoad(history, {threshold: 70, intervalMinutes});

      expect(result.wifi24.kind).toBe(kind);
      expect(result.wifi5.kind).toBe(kind);
      expect(result.worst.kind).toBe(kind);
      expect(result.highlighted).toBe(false);
    }
  });

  it('treats a missing radio reply as an empty band and assesses the other one', () => {
    const fixture = loadFixture<RawFixture>('channel-utilization-missing-radio.json');
    const missing = part(fixture, 7, CHART_PATH);
    const telemetry = parseCapture(
      fixture,
      [
        {interface: 'WifiMaster0', chart: part(fixture, 3, CHART_PATH)},
        {interface: 'WifiMaster1', chart: missing},
      ],
      [
        {interface: 'WifiMaster0', chart: part(fixture, 5, CHART_PATH)},
        {interface: 'WifiMaster1', chart: missing},
      ],
    );

    expect(telemetry?.telemetry.wifi5).toEqual({times: [], values: []});
    expect(telemetry?.telemetry.airtime?.wifi5).toEqual({seconds: [], minutes: []});

    const result = assessNodeLoad(telemetry?.telemetry.airtime, {threshold: 70, intervalMinutes: 3});

    expectData(result.wifi24);
    expect(result.worst).toEqual(result.wifi24);
  });
});
