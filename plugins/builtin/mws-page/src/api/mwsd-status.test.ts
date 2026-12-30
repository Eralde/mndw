import {describe, expect, it} from 'vitest';
import {
  MWSD_STATUS_STALE_AFTER_MS,
  type RebootWatch,
  mergePersistentSessions,
  newPersistentSessionSnapshot,
  parsePersistentSessionsResponse,
  retainPersistentSessionsForNodes,
} from './mwsd-status';
import {normalizeMac} from './normalize';
import {REBOOT_WAIT_LIMIT_MS, RECONNECT_LABEL_MS} from '../domain/mws/connection-state';
import type {MwsNode} from '../domain/mws/mws.types';

const MAC = 'aa:bb:cc:dd:ee:ff';

function node(id: string, isController = false): MwsNode {
  return {
    id,
    cid: isController ? null : 'cid-1',
    name: isController ? 'Controller' : 'Extender',
    model: null,
    ip: null,
    mac: id,
    isController,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: false,
  };
}

describe('mwsd status', () => {
  it('parses target and authenticated-session counts for setup decisions', () => {
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentTargetCount: 2,
        persistentSessionCount: 0,
        persistentSessions: [],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    expect(snapshot).toMatchObject({available: true, targetCount: 2, sessionCount: 0, countsKnown: true});
  });

  it('marks a live session with fresh telemetry as live', () => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: new Date(now).toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true, telemetry: {sampledAt: new Date(now - 1_000).toISOString()}}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const roots = mergePersistentSessions([node(MAC)], snapshot, now);

    expect(roots[0]?.mwsdStatus).toEqual({state: 'live', lastTelemetryAt: now - 1_000});
    expect(roots[0]?.persistentSession).toBe(true);
  });

  it('preserves explicitly unknown radio power', () => {
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [{
          mac: MAC,
          live: true,
          power2g: {value: null, available: true},
          power5g: {value: 75, available: true},
        }],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const roots = mergePersistentSessions([node(MAC)], snapshot, Date.parse('2026-08-12T10:00:00Z'));

    expect(roots[0]?.wifiPower).toEqual({
      power2g: {value: null, available: true},
      power5g: {value: 75, available: true},
    });
  });

  it('surfaces CPU, memory (as percent), and per-band Wi-Fi utilization onto the node', () => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: new Date(now).toISOString(),
        persistentAvailable: true,
        persistentSessions: [{
          mac: MAC,
          live: true,
          telemetry: {
            sampledAt: new Date(now - 1_000).toISOString(),
            system: {memtotal: 1000, uptime: '5021'},
            // `show.system.rrd.*` lists the newest tick first and writes `t` as a string.
            cpuRrd: {data: [{t: '103', v: 31}, {t: '100', v: 27}]},
            memoryRrd: {data: [{t: '103', v: 750}, {t: '100', v: 500}]},
            wifiUtil: [
              {interface: 'WifiMaster0', t: [200, 203], load: [28, 31]},
              {interface: 'WifiMaster1', t: [200], load: [10]},
            ],
            wifiUtilMinute: [
              {interface: 'WifiMaster0', t: [60, 120], load: [40, 44]},
              {interface: 'WifiMaster1', t: [120], load: [9]},
            ],
          },
        }],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const telemetry = mergePersistentSessions([node(MAC)], snapshot, now)[0]?.liveTelemetry;
    const anchor = now - 1_000;

    expect(telemetry?.sampledAt).toBe(anchor);
    expect(telemetry?.cpu).toEqual({times: [anchor - 3_000, anchor], values: [27, 31]});
    expect(telemetry?.memory).toEqual({times: [anchor - 3_000, anchor], values: [50, 75]});
    // Newest Wi-Fi sample is anchored at sampledAt; the earlier one is 3s before.
    expect(telemetry?.wifi24).toEqual({times: [anchor - 3_000, anchor], values: [28, 31]});
    expect(telemetry?.wifi5).toEqual({times: [anchor], values: [10]});
    // The load history keeps the router's own seconds instead of the epoch anchor.
    expect(telemetry?.airtime?.uptime).toBe(5021);
    expect(telemetry?.airtime?.wifi24).toEqual({
      seconds: [{start: 200, load: 28}, {start: 203, load: 31}],
      minutes: [{start: 60, load: 40}, {start: 120, load: 44}],
    });
    expect(telemetry?.airtime?.wifi5).toEqual({seconds: [{start: 200, load: 10}], minutes: [{start: 120, load: 9}]});
  });

  it('drops a load series whose times and loads do not pair up', () => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: new Date(now).toISOString(),
        persistentAvailable: true,
        persistentSessions: [{
          mac: MAC,
          live: true,
          telemetry: {
            sampledAt: new Date(now).toISOString(),
            system: {uptime: '500'},
            wifiUtil: [
              {interface: 'WifiMaster0', t: [10, 13], load: [20]},
              {interface: 'WifiMaster1', t: [20], load: [7]},
            ],
          },
        }],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const telemetry = mergePersistentSessions([node(MAC)], snapshot, now)[0]?.liveTelemetry;

    expect(telemetry?.airtime?.wifi24).toEqual({seconds: [], minutes: []});
    expect(telemetry?.airtime?.wifi5).toEqual({seconds: [{start: 20, load: 7}], minutes: []});
  });

  it('drops memory history when the total is unknown but keeps other series', () => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: new Date(now).toISOString(),
        persistentAvailable: true,
        persistentSessions: [{
          mac: MAC,
          live: true,
          telemetry: {
            sampledAt: new Date(now).toISOString(),
            cpuRrd: {data: [{t: 100, v: 5}]},
            memoryRrd: {data: [{t: 100, v: 500}]},
          },
        }],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const telemetry = mergePersistentSessions([node(MAC)], snapshot, now)[0]?.liveTelemetry;

    expect(telemetry?.cpu).toEqual({times: [now], values: [5]});
    expect(telemetry?.memory).toEqual({times: [], values: []});
    expect(telemetry?.wifi24).toEqual({times: [], values: []});
    expect(telemetry?.airtime).toBeUndefined();
  });

  it('ages cached live telemetry to stale at merge time', () => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: new Date(now).toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true, telemetry: {sampledAt: new Date(now - 1_000).toISOString()}}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );
    const roots = [node(MAC)];

    expect(mergePersistentSessions(roots, snapshot, now)[0]?.mwsdStatus?.state).toBe('live');
    expect(mergePersistentSessions(roots, snapshot, now + MWSD_STATUS_STALE_AFTER_MS)[0]?.mwsdStatus?.state)
      .toBe('stale');
  });

  it('preserves the controller\'s direct-RCI telemetry through a persistent-session merge', () => {
    const controller = {...node('ctrl-mac', true), liveTelemetry: {
      sampledAt: 5_000,
      cpu: {times: [1], values: [7]},
      memory: {times: [], values: []},
      wifi24: {times: [1], values: [22]},
      wifi5: {times: [], values: []},
    }};
    const extender = node(MAC);

    controller.children = [{type: 'wireless' as const, node: extender}];

    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true, telemetry: {sampledAt: '2026-08-12T10:00:00Z'}}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const merged = mergePersistentSessions([controller], snapshot, Date.parse('2026-08-12T10:00:00Z'));

    expect(merged[0]?.liveTelemetry?.wifi24.values).toEqual([22]);
    expect(merged[0]?.persistentSession).toBeUndefined();
  });

  it('marks non-live sessions offline', () => {
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: false}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    expect(mergePersistentSessions([node(MAC)], snapshot, Date.now())[0]?.mwsdStatus?.state).toBe('offline');
  });

  it('retains the last-good timestamp when a present session omits telemetry', () => {
    const mac = normalizeMac(MAC);
    const sampledAt = Date.parse('2026-08-12T09:59:59Z');
    const previous = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T09:59:59Z',
        persistentAvailable: true,
        persistentSessions: [{mac, live: true, telemetry: {sampledAt: new Date(sampledAt).toISOString()}}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );
    const next = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [{mac, live: true}],
      },
      previous,
    );

    expect(next.sessions.get(mac)?.lastTelemetryAt).toBe(sampledAt);
  });

  it('turns absent sessions into offline tombstones until topology pruning', () => {
    const previous = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T09:59:59Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );
    const reconciled = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [],
      },
      previous,
    );

    expect(reconciled.sessions.get(MAC)).toMatchObject({live: false});
    expect(mergePersistentSessions([node(MAC)], reconciled, Date.now())[0]?.mwsdStatus?.state).toBe('offline');
    expect(retainPersistentSessionsForNodes([], reconciled).sessions.has(MAC)).toBe(false);
  });

  it('reads the accepted reboots by MAC from their age and skips malformed entries', () => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [],
        reboots: [
          {mac: MAC.toUpperCase(), acceptedAt: '2026-08-12T09:59:00Z', ageMs: 61_000},
          {mac: 'aa:bb:cc:dd:ee:02', acceptedAt: '2026-08-12T09:59:00Z'},
          {mac: 'aa:bb:cc:dd:ee:03', acceptedAt: '2026-08-12T09:59:00Z', ageMs: -1},
          {acceptedAt: '2026-08-12T09:59:00Z', ageMs: 5},
        ],
      },
      newPersistentSessionSnapshot(true, new Map()),
      now,
    );

    expect([...snapshot.reboots]).toEqual([[MAC, now - 61_000]]);
  });

  it('marks a node rebooting for as long as mwsd lists the reboot, and ends at the wait limit', () => {
    const start = Date.parse('2026-08-12T10:00:00Z');
    const stateAt = (sessions: unknown[], elapsed: number, isOnline = true, acceptedAt = '2026-08-12T10:00:00Z') => {
      const now = start + elapsed;
      const snapshot = parsePersistentSessionsResponse(
        {
          lastRefreshAt: '2026-08-12T10:00:00Z',
          persistentAvailable: true,
          persistentSessions: sessions,
          reboots: [{mac: MAC, acceptedAt, ageMs: elapsed}],
        },
        newPersistentSessionSnapshot(true, new Map()),
        now,
      );

      return mergePersistentSessions([{...node(MAC), isOnline}], snapshot, now)[0]?.connectionState;
    };
    const live = [{mac: MAC, live: true}];
    const notLive = [{mac: MAC, live: false}];

    expect(stateAt(live, 5_000)).toBe('rebooting');
    expect(stateAt(notLive, 90_000)).toBe('rebooting');

    // A session that looks live may still be the old one: mwsd drops the reboot when the new session is proved.
    expect(stateAt(live, 90_000)).toBe('rebooting');

    // The session entry is gone while the extender reboots; the reboot list alone keeps the state.
    expect(stateAt([], 90_000)).toBe('rebooting');
    expect(stateAt([], REBOOT_WAIT_LIMIT_MS - 1, false)).toBe('rebooting');
    expect(stateAt(notLive, REBOOT_WAIT_LIMIT_MS, false)).toBeUndefined();

    // The device's own clock (`acceptedAt`) is not used: a clock that is hours off changes nothing.
    expect(stateAt(live, 5_000, true, '2020-01-01T00:00:00Z')).toBe('rebooting');
    expect(stateAt(live, 90_000, true, '2040-01-01T00:00:00Z')).toBe('rebooting');
  });

  describe('a reboot proved over by the uptime', () => {
    const start = Date.parse('2026-08-12T10:00:00Z');
    const withUptime = (uptime: number | null): MwsNode => ({
      ...node(MAC),
      system: {cpuload: null, memoryUsed: null, memoryTotal: null, uptime},
    });
    const poll = (
      watch: Map<string, RebootWatch>,
      elapsed: number,
      uptime: number | null,
      reboots = true,
      acceptedAfter = 0,
    ) => {
      const now = start + elapsed;
      const snapshot = parsePersistentSessionsResponse(
        {
          lastRefreshAt: '2026-08-12T10:00:00Z',
          persistentAvailable: true,
          persistentSessions: [{mac: MAC, live: false}],
          reboots: reboots ? [{mac: MAC, acceptedAt: 'x', ageMs: elapsed - acceptedAfter}] : [],
        },
        newPersistentSessionSnapshot(true, new Map()),
        now,
      );

      return mergePersistentSessions([withUptime(uptime)], snapshot, now, new Map(), watch)[0]?.connectionState;
    };

    it('ends when the uptime falls below the one at the first sight, and stays ended', () => {
      const watch = new Map<string, RebootWatch>();

      expect(poll(watch, 2_000, 433)).toBe('rebooting');
      // The uptime stands still for about 75 seconds while the node is down.
      expect(poll(watch, 40_000, 433)).toBe('rebooting');
      // Just after the return the uptime is an empty string, which reads as not known yet.
      expect(poll(watch, 80_000, null)).toBe('rebooting');
      expect(poll(watch, 84_000, 51)).toBe('reconnecting');
      expect(poll(watch, 120_000, 90)).toBe('reconnecting');
    });

    it('does not end for a node whose power was pulled: its uptime stands still', () => {
      const watch = new Map<string, RebootWatch>();

      expect(poll(watch, 2_000, 111)).toBe('rebooting');
      expect(poll(watch, 200_000, 111)).toBe('rebooting');
    });

    it('starts afresh for the next reboot', () => {
      const watch = new Map<string, RebootWatch>();

      poll(watch, 2_000, 433);

      expect(poll(watch, 84_000, 51)).toBe('reconnecting');
      expect(poll(watch, 100_000, 67, false)).toBe('reconnecting');
      expect(poll(watch, 120_000, 2_000)).toBe('rebooting');
      expect(poll(watch, 130_000, 2_010)).toBe('rebooting');
    });

    it('watches a second reboot that mwsd lists while the first is still listed', () => {
      const watch = new Map<string, RebootWatch>();

      poll(watch, 2_000, 433);

      expect(poll(watch, 84_000, 51)).toBe('reconnecting');
      // No poll without a reboot in between: the second accept is 110 seconds after the first.
      expect(poll(watch, 120_000, 90, true, 110_000)).toBe('rebooting');
      expect(poll(watch, 130_000, 100, true, 110_000)).toBe('rebooting');
      expect(poll(watch, 200_000, 20, true, 110_000)).toBe('reconnecting');
    });

    it('keeps its baseline over a failed poll that reports no reboots', () => {
      const watch = new Map<string, RebootWatch>();
      const now = start + 30_000;
      const failed = newPersistentSessionSnapshot(false, new Map());

      poll(watch, 2_000, 433);
      mergePersistentSessions([withUptime(433)], failed, now, new Map(), watch);

      expect(poll(watch, 84_000, 51)).toBe('reconnecting');
    });
  });

  it('marks an online node without a session reconnecting for 3 minutes from the first sighting', () => {
    const start = Date.parse('2026-08-12T10:00:00Z');
    const since = new Map<string, number>();
    const offline = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: false}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );
    const live = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T10:00:00Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true}],
      },
      offline,
    );
    const stateAt = (snapshot: typeof offline, at: number, online = true) =>
      mergePersistentSessions([{...node(MAC), isOnline: online}], snapshot, at, since)[0]?.connectionState;

    expect(stateAt(offline, start)).toBe('reconnecting');
    expect(stateAt(offline, start + RECONNECT_LABEL_MS - 1)).toBe('reconnecting');
    expect(stateAt(offline, start + RECONNECT_LABEL_MS)).toBeUndefined();

    // The 3 minutes restart only after the node had a live session or was offline in between.
    expect(stateAt(live, start + RECONNECT_LABEL_MS + 1000)).toBeUndefined();
    expect(stateAt(offline, start + RECONNECT_LABEL_MS + 2000)).toBe('reconnecting');
    expect(stateAt(offline, start + RECONNECT_LABEL_MS + 3000, false)).toBeUndefined();
    expect(stateAt(offline, start + 2 * RECONNECT_LABEL_MS)).toBe('reconnecting');
  });

  it('returns null for malformed envelopes', () => {
    const previous = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T09:59:59Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: false}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const next = parsePersistentSessionsResponse({lastRefreshAt: '2026-08-12T10:00:00Z'}, previous);

    expect(next).toBeNull();
  });

  it.each([
    {name: 'non-numeric value', power: {value: '75', available: true}},
    {name: 'out-of-range value', power: {value: 101, available: true}},
    {name: 'non-boolean availability', power: {value: 50, available: 'yes'}},
  ])('marks malformed radio power unavailable: $name', ({power}) => {
    const now = Date.parse('2026-08-12T10:00:00Z');
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: new Date(now).toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true, power2g: power}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );
    const roots = mergePersistentSessions([node(MAC)], snapshot, now);

    expect(roots[0]?.wifiPower?.power2g).toEqual({value: null, available: false});
  });

  it('returns null for invalid non-null timestamps', () => {
    const previous = newPersistentSessionSnapshot(true, new Map());

    expect(parsePersistentSessionsResponse(
      {
        lastRefreshAt: 'not-a-timestamp',
        persistentAvailable: true,
        persistentSessions: [],
      },
      previous,
    )).toBeNull();
  });

  it('preserves the prior snapshot until first enumeration completes', () => {
    const previous = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T09:59:59Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );

    const next = parsePersistentSessionsResponse(
      {
        lastRefreshAt: null,
        persistentAvailable: true,
        persistentSessions: [],
      },
      previous,
    );

    expect(next).toBe(previous);
  });

  it('marks missing persistent source unavailable while preserving sessions', () => {
    const previous = parsePersistentSessionsResponse(
      {
        lastRefreshAt: '2026-08-12T09:59:59Z',
        persistentAvailable: true,
        persistentSessions: [{mac: MAC, live: true}],
      },
      newPersistentSessionSnapshot(true, new Map()),
    );
    const snapshot = parsePersistentSessionsResponse(
      {
        lastRefreshAt: null,
        persistentAvailable: false,
        persistentSessions: [],
      },
      previous,
    );
    const roots = mergePersistentSessions([node(MAC)], snapshot, Date.now());

    expect(snapshot.available).toBe(false);
    expect(snapshot.sessions).toBe(previous.sessions);
    expect(roots[0]?.mwsdStatus).toEqual({state: 'unavailable', lastTelemetryAt: null});
    expect(roots[0]?.persistentSession).toBeUndefined();
  });

  it('omits persistent-derived fields on controller nodes', () => {
    const roots = mergePersistentSessions(
      [node(MAC, true)],
      parsePersistentSessionsResponse(
        {
          lastRefreshAt: '2026-08-12T10:00:00Z',
          persistentAvailable: true,
          persistentSessions: [{mac: MAC, live: true}],
        },
        newPersistentSessionSnapshot(true, new Map()),
      ),
      Date.now(),
    );

    expect(roots[0]?.mwsdStatus).toBeUndefined();
    expect(roots[0]?.persistentSession).toBeUndefined();
    expect(roots[0]?.wifiPower).toBeUndefined();
  });
});
