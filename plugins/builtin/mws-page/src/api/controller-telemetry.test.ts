import {describe, expect, it} from 'vitest';
import {parseControllerTelemetry} from './controller-telemetry';

describe('parseControllerTelemetry', () => {
  it('assembles current values plus history series from raw RCI responses', () => {
    const now = 1_000_000;
    const result = parseControllerTelemetry(
      {cpuload: 12, memory: '500/1000', memtotal: 1000, uptime: '5021'},
      // `show.system.rrd.*` lists the newest tick first and writes `t` as a string.
      {data: [{t: '103', v: 14}, {t: '100', v: 10}]},
      {data: [{t: '103', v: 500}, {t: '100', v: 400}]},
      [
        {
          interface: 'WifiMaster0',
          chart: {
            data: [
              {t: 197, v: {load: 0, flags: ''}},
              {t: 200, v: {load: 28, flags: 'v'}},
              {t: 203, v: {load: 31}},
            ],
          },
        },
        {
          interface: 'WifiMaster1',
          chart: null,
        },
      ],
      [
        {
          interface: 'WifiMaster0',
          chart: {data: [{t: 120, v: {load: 20, flags: 'v'}}, {t: 180, v: {load: 0, flags: ''}}]},
        },
        {
          interface: 'WifiMaster1',
          chart: {data: [{t: 120, v: {load: 5, flags: 'v'}}]},
        },
      ],
      now,
    );

    expect(result?.cpuload).toBe(12);
    expect(result?.memoryUsed).toBe(500);
    expect(result?.memoryTotal).toBe(1000);
    expect(result?.telemetry.cpu).toEqual({times: [now - 3_000, now], values: [10, 14]});
    // Memory RRD is used-bytes; parseLiveTelemetry converts to percent against memtotal.
    expect(result?.telemetry.memory).toEqual({times: [now - 3_000, now], values: [40, 50]});
    expect(result?.telemetry.wifi24).toEqual({times: [now - 3_000, now], values: [28, 31]});
    expect(result?.telemetry.wifi5).toEqual({times: [], values: []});
    // The load history keeps router seconds; the empty-flags point is padding.
    expect(result?.telemetry.airtime?.uptime).toBe(5021);
    expect(result?.telemetry.airtime?.wifi24).toEqual({
      seconds: [{start: 200, load: 28}, {start: 203, load: 31}],
      minutes: [{start: 120, load: 20}],
    });
    expect(result?.telemetry.airtime?.wifi5).toEqual({seconds: [], minutes: [{start: 120, load: 5}]});
  });

  it('degrades gracefully when the system query is missing', () => {
    const result = parseControllerTelemetry(null, null, null, [], [], 1_000);

    expect(result?.cpuload).toBeNull();
    expect(result?.memoryUsed).toBeNull();
    expect(result?.telemetry.cpu).toEqual({times: [], values: []});
    expect(result?.telemetry.airtime).toBeUndefined();
  });
});
