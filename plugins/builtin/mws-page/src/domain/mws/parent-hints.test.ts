import {describe, expect, it} from 'vitest';
import type {
  ParentEvent,
  ParentHistory,
  ParentLinkType,
  ParentNodeHistory,
  ParentUsage,
} from '../../api/parent-history-api';
import {computeParentHints} from './parent-hints';
import type {MwsNode} from './mws.types';

const CONTROLLER = '02:7d:4a:91:c3:10';
const E1 = '02:7d:4a:91:c3:21';
const E2 = '02:7d:4a:91:c3:32';
const E3 = '02:7d:4a:91:c3:43';
const NOW = 1_790_100_000;
const MINUTE = 60;

const node = (mac: string, overrides: Partial<MwsNode> = {}): MwsNode => {
  return {
    id: mac,
    cid: null,
    name: mac,
    model: null,
    ip: null,
    mac,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: true,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...overrides,
  };
};

/** controller → E1 → E3, controller → E2. */
const tree = (offline: string[] = []): MwsNode[] => {
  const controller = node(CONTROLLER, {isController: true});
  const e1 = node(E1, {isOnline: !offline.includes(E1)});
  const e2 = node(E2, {isOnline: !offline.includes(E2)});
  const e3 = node(E3, {isOnline: !offline.includes(E3)});

  e1.children = [{type: 'wireless', node: e3}];
  controller.children = [{type: 'wireless', node: e1}, {type: 'wireless', node: e2}];

  return [controller];
};

const usage = (mac: string, overrides: Partial<ParentUsage> = {}): ParentUsage => {
  return {mac, minutes: 30, rssiMedian: -50, txrateMedian: 300, lastUsedAt: NOW - 3600, ...overrides};
};

const nodeHistory = (overrides: Partial<ParentNodeHistory> = {}): ParentNodeHistory => {
  return {
    parent: E2,
    linkType: 'wireless',
    since: NOW - 10 * MINUTE,
    recent: {rssiMedian: -70, txrateMedian: 300, samples: 10},
    parents: [usage(CONTROLLER, {rssiMedian: -60})],
    ...overrides,
  };
};

const event = (kind: ParentEvent['kind'], secondsAgo: number, mac = E1): ParentEvent => {
  return {
    t: NOW - secondsAgo,
    mac,
    kind,
    from: null,
    to: null,
    link: {type: null, rssi: null, txrate: null, speed: null, cost: null},
    late: false,
  };
};

const history = (nodes: Record<string, ParentNodeHistory>, events: ParentEvent[] = []): ParentHistory => {
  return {state: 'ok', since: NOW - 86_400, events, nodes: new Map(Object.entries(nodes))};
};

const hintsFor = (
  e1: Partial<ParentNodeHistory>,
  events: ParentEvent[] = [],
  roots: MwsNode[] = tree(),
): ReturnType<typeof computeParentHints> => {
  return computeParentHints(roots, history({[E1]: nodeHistory(e1)}, events), NOW);
};

describe('computeParentHints: weaker-than-before', () => {
  it('names the earlier parent and both medians when it was 10 dB better', () => {
    expect(hintsFor({}).get(E1)).toEqual([{
      kind: 'weaker-than-before',
      basis: 'rssi',
      before: {mac: CONTROLLER, rssi: -60, txrate: 300},
      now: {mac: E2, rssi: -70, txrate: 300},
    }]);
  });

  it.each([
    ['9.5 dB better does not fire', -79.5, null],
    ['10 dB better fires', -80, 'rssi'],
    ['more than 10 dB better fires', -85, 'rssi'],
  ])('%s', (_name, currentRssi, basis) => {
    const hints = hintsFor({recent: {rssiMedian: currentRssi, txrateMedian: 300, samples: 10}, parents: [
      usage(CONTROLLER, {rssiMedian: -70}),
    ]});

    expect(hints.get(E1)?.[0]).toEqual(basis === null ? undefined : expect.objectContaining({basis}));
  });

  it.each([
    ['just under 2x the TX rate does not fire', 599, false],
    ['exactly 2x the TX rate fires', 600, true],
  ])('%s', (_name, previousRate, fires) => {
    const hints = hintsFor({
      recent: {rssiMedian: -60, txrateMedian: 300, samples: 10},
      parents: [usage(CONTROLLER, {rssiMedian: -60, txrateMedian: previousRate})],
    });

    expect(hints.get(E1)?.[0]).toEqual(
      fires
        ? {
          kind: 'weaker-than-before',
          basis: 'txrate',
          before: {mac: CONTROLLER, rssi: -60, txrate: 600},
          now: {mac: E2, rssi: -60, txrate: 300},
        }
        : undefined,
    );
  });

  it('prefers the RSSI comparison when both fire, and the parent with the biggest gain', () => {
    const hints = hintsFor(
      {
        recent: {rssiMedian: -80, txrateMedian: 100, samples: 10},
        parents: [
          usage('02:7d:4a:91:c3:54', {rssiMedian: -65, txrateMedian: 900}),
          usage(CONTROLLER, {rssiMedian: -50, txrateMedian: 500}),
        ],
      },
      [],
      [...tree(), node('02:7d:4a:91:c3:54')],
    );

    expect(hints.get(E1)).toEqual([expect.objectContaining({
      basis: 'rssi',
      before: {mac: CONTROLLER, rssi: -50, txrate: 500},
    })]);
  });

  it('compares the TX rate with the parent of the biggest gain when RSSI does not decide', () => {
    const hints = hintsFor(
      {
        recent: {rssiMedian: null, txrateMedian: 300, samples: 10},
        parents: [
          usage('02:7d:4a:91:c3:54', {rssiMedian: null, txrateMedian: 900}),
          usage(CONTROLLER, {rssiMedian: null, txrateMedian: 700}),
        ],
      },
      [],
      [...tree(), node('02:7d:4a:91:c3:54')],
    );

    expect(hints.get(E1)).toEqual([expect.objectContaining({
      basis: 'txrate',
      before: {mac: '02:7d:4a:91:c3:54', rssi: null, txrate: 900},
    })]);
  });

  it.each([
    ['just under 10 minutes on the current parent', 10 * MINUTE - 1, false],
    ['exactly 10 minutes on the current parent', 10 * MINUTE, true],
    ['an unknown start (0)', NOW, false],
  ])('%s', (_name, secondsAgo, fires) => {
    const since = secondsAgo === NOW ? 0 : NOW - secondsAgo;

    expect(hintsFor({since}).has(E1)).toBe(fires);
  });

  it.each([
    ['just under 30 minutes on the other parent', 29.9, false],
    ['exactly 30 minutes on the other parent', 30, true],
  ])('%s', (_name, minutes, fires) => {
    expect(hintsFor({parents: [usage(CONTROLLER, {minutes, rssiMedian: -60})]}).has(E1)).toBe(fires);
  });

  it('ignores the current parent, the extender itself and a parent without numbers', () => {
    const hints = hintsFor({
      parents: [
        usage(E2, {rssiMedian: -30}),
        usage(E1, {rssiMedian: -30}),
        usage(CONTROLLER, {rssiMedian: null, txrateMedian: null}),
      ],
    });

    expect(hints.has(E1)).toBe(false);
  });

  it('skips an earlier parent that is below the extender in the tree', () => {
    expect(hintsFor({parents: [usage(E3, {rssiMedian: -40})]}).has(E1)).toBe(false);
  });

  it('skips an earlier parent that is offline now or not in the tree', () => {
    expect(hintsFor({parents: [usage(E2, {rssiMedian: -40})], parent: CONTROLLER}, [], tree([E2])).has(E1)).toBe(false);
    expect(hintsFor({parents: [usage('02:7d:4a:91:c3:99', {rssiMedian: -40})]}).has(E1)).toBe(false);
  });

  it('accepts the controller as the earlier parent', () => {
    expect(hintsFor({}).get(E1)?.[0]?.kind).toBe('weaker-than-before');
  });

  it('needs current numbers to compare with', () => {
    expect(hintsFor({recent: {rssiMedian: null, txrateMedian: null, samples: 0}}).has(E1)).toBe(false);
    expect(
      hintsFor({recent: {rssiMedian: -70, txrateMedian: 0, samples: 10}, parents: [
        usage(CONTROLLER, {rssiMedian: null, txrateMedian: 100}),
      ]}).has(E1),
    ).toBe(false);
  });
});

describe('computeParentHints: flapping', () => {
  const calm = {parents: [], recent: {rssiMedian: -50, txrateMedian: 300, samples: 10}};

  it.each([
    ['2 changes in the last hour do not fire', [event('parent', 60), event('reconnect', 120)], false],
    ['3 changes in the last hour fire', [event('parent', 60), event('reconnect', 120), event('parent', 180)], true],
    [
      'an event exactly 60 minutes ago counts',
      [event('parent', 3600), event('parent', 60), event('parent', 120)],
      true,
    ],
    ['an event 60 minutes and 1 second ago does not', [
      event('parent', 3601),
      event('parent', 60),
      event('parent', 120),
    ], false],
    [
      'offline and online events do not count',
      [event('parent', 60), event('offline', 120), event('online', 180)],
      false,
    ],
    ['events of another extender do not count', [
      event('parent', 60, E2),
      event('parent', 70, E2),
      event('parent', 80, E2),
    ], false],
  ])('%s', (_name, events, fires) => {
    const hints = hintsFor(calm, events);

    expect(hints.get(E1)).toEqual(fires ? [{kind: 'flapping', count: 3}] : undefined);
  });

  it('counts every recent change, and comes after the weaker hint when both apply', () => {
    const hints = hintsFor({}, [1, 2, 3, 4].map((seconds) => event('reconnect', seconds * MINUTE)));

    expect(hints.get(E1)?.map((hint) => hint.kind)).toEqual(['weaker-than-before', 'flapping']);
    expect(hints.get(E1)?.[1]).toEqual({kind: 'flapping', count: 4});
  });
});

describe('computeParentHints: who gets a hint', () => {
  const flappingEvents = [event('parent', 60), event('parent', 120), event('parent', 180)];

  it.each<[string, ParentLinkType | null]>([
    ['a wired link', 'wired'],
    ['an unknown link type', null],
  ])('never gives %s a hint', (_name, linkType) => {
    expect(hintsFor({linkType}, flappingEvents).has(E1)).toBe(false);
  });

  it('gives the controller no hint, even with history for it', () => {
    const controllerHistory = nodeHistory({parent: E1, parents: [usage(E2, {rssiMedian: -40})]});
    const hints = computeParentHints(
      tree(),
      history(
        {[CONTROLLER]: controllerHistory},
        [
          event('parent', 60, CONTROLLER),
          event('parent', 120, CONTROLLER),
          event('parent', 180, CONTROLLER),
        ],
      ),
      NOW,
    );

    expect(hints.size).toBe(0);
  });

  it('gives an extender that is offline now, or has no parent, no hint', () => {
    expect(hintsFor({}, flappingEvents, tree([E1])).has(E1)).toBe(false);
    expect(hintsFor({parent: null}, flappingEvents).has(E1)).toBe(false);
  });

  it('gives nothing for an extender missing from the history or the tree', () => {
    expect(computeParentHints(tree(), history({}, flappingEvents), NOW).size).toBe(0);
    expect(computeParentHints([], history({[E1]: nodeHistory()}, flappingEvents), NOW).size).toBe(0);
  });

  it.each(['starting', 'unavailable'] as const)('gives nothing while the history is %s', (state) => {
    const source = history({[E1]: nodeHistory()}, flappingEvents);

    expect(computeParentHints(tree(), {...source, state}, NOW).size).toBe(0);
  });

  it('gives nothing without a history', () => {
    expect(computeParentHints(tree(), null, NOW).size).toBe(0);
  });
});
