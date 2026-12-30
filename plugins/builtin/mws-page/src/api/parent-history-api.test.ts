import {createTestBackend, testBackendErrors} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MwsApiParseError} from './normalize';
import {decodeParentHistory, fetchParentHistory} from './parent-history-api';

const CONTROLLER = '02:7d:4a:91:c3:10';
const EXTENDER = '02:7d:4a:91:c3:21';
const OTHER = '02:7d:4a:91:c3:32';

// The shape `GET history` answers in `backend/internal/parenthistory` (`Response`).
const answer = (): Record<string, unknown> => {
  return {
    state: 'ok',
    since: 1_790_000_000,
    events: [
      {
        t: 1_790_000_600,
        mac: EXTENDER,
        kind: 'parent',
        from: CONTROLLER,
        to: OTHER,
        link: {type: 'wireless', rssi: -61, txrate: 300},
      },
      {
        t: 1_790_001_200,
        mac: EXTENDER,
        kind: 'offline',
        from: OTHER,
        link: {},
        late: true,
      },
    ],
    nodes: {
      [EXTENDER]: {
        parent: OTHER,
        linkType: 'wireless',
        since: 1_790_000_600,
        recent: {rssiMedian: -61, txrateMedian: 300, samples: 10},
        parents: [
          {mac: OTHER, minutes: 12.5, rssiMedian: -61, txrateMedian: 300, lastUsedAt: 1_790_001_100},
          {mac: CONTROLLER, minutes: 90, lastUsedAt: 1_790_000_500},
        ],
      },
      [OTHER]: {parent: '', since: 0, recent: {samples: 0}, parents: []},
    },
  };
};

describe('decodeParentHistory', () => {
  it('decodes the route answer, with absent optional fields as null', () => {
    const history = decodeParentHistory(answer());

    expect(history.state).toBe('ok');
    expect(history.since).toBe(1_790_000_000);
    expect(history.events[0]).toEqual({
      t: 1_790_000_600,
      mac: EXTENDER,
      kind: 'parent',
      from: CONTROLLER,
      to: OTHER,
      link: {type: 'wireless', rssi: -61, txrate: 300, speed: null, cost: null},
      late: false,
    });
    expect(history.events[1]).toMatchObject({kind: 'offline', from: OTHER, to: null, late: true});
    expect(history.events[1]?.link).toEqual({type: null, rssi: null, txrate: null, speed: null, cost: null});
    expect(history.nodes.get(EXTENDER)?.parents[1]).toEqual({
      mac: CONTROLLER,
      minutes: 90,
      rssiMedian: null,
      txrateMedian: null,
      lastUsedAt: 1_790_000_500,
    });
    expect(history.nodes.get(OTHER)).toEqual({
      parent: null,
      linkType: null,
      since: 0,
      recent: {rssiMedian: null, txrateMedian: null, samples: 0},
      parents: [],
    });
  });

  it('puts the reboots among the events by time, before an event of the same second, and needs none', () => {
    const body = answer();

    body.reboots = [{t: 1_790_001_200, mac: EXTENDER}, {t: 1_790_000_100, mac: EXTENDER.toUpperCase(), late: true}];

    const events = decodeParentHistory(body).events;

    expect(events.map((event) => `${event.t}:${event.kind}`)).toEqual([
      '1790000100:reboot',
      '1790000600:parent',
      '1790001200:reboot',
      '1790001200:offline',
    ]);
    expect(events[0]).toEqual({
      t: 1_790_000_100,
      mac: EXTENDER,
      kind: 'reboot',
      from: null,
      to: null,
      link: {type: null, rssi: null, txrate: null, speed: null, cost: null},
      late: true,
    });
    expect(decodeParentHistory(answer()).events.map((event) => event.kind)).toEqual(['parent', 'offline']);
  });

  it('decodes the states without a recording as an empty history', () => {
    const history = decodeParentHistory({state: 'starting', since: null, events: [], nodes: {}});

    expect(history).toEqual({state: 'starting', since: null, events: [], nodes: new Map()});
  });

  it('normalizes the MACs it keys on', () => {
    const body = answer();

    body.nodes = {[EXTENDER.toUpperCase().replaceAll(':', '-')]: (body.nodes as Record<string, unknown>)[EXTENDER]};

    expect([...decodeParentHistory(body).nodes.keys()]).toEqual([EXTENDER]);
  });

  it.each<[string, (body: Record<string, unknown>) => unknown]>([
    ['a non-object answer', () => 'ok'],
    ['an array answer', () => []],
    ['an unknown state', (body) => ({...body, state: 'broken'})],
    ['a missing state', ({state: _state, ...rest}) => rest],
    ['events that are not a list', (body) => ({...body, events: {}})],
    ['an unknown event kind', (body) => ({...body, events: [{t: 1, mac: EXTENDER, kind: 'moved'}]})],
    ['a reboot kind among the events', (body) => ({...body, events: [{t: 1, mac: EXTENDER, kind: 'reboot'}]})],
    ['reboots that are not a list', (body) => ({...body, reboots: {}})],
    ['a reboot with a bad MAC', (body) => ({...body, reboots: [{t: 1, mac: 'nope'}]})],
    ['a reboot without a time', (body) => ({...body, reboots: [{mac: EXTENDER}]})],
    ['an event without a time', (body) => ({...body, events: [{mac: EXTENDER, kind: 'parent'}]})],
    ['a negative event time', (body) => ({...body, events: [{t: -1, mac: EXTENDER, kind: 'parent'}]})],
    ['an event with a bad MAC', (body) => ({...body, events: [{t: 1, mac: 'nope', kind: 'parent'}]})],
    ['a non-numeric RSSI', (body) => ({...body, events: [{t: 1, mac: EXTENDER, kind: 'parent', link: {rssi: '-61'}}]})],
    ['an unknown link type', (body) => ({...body, events: [{t: 1, mac: EXTENDER, kind: 'parent', link: {type: 'x'}}]})],
    ['nodes that are not an object', (body) => ({...body, nodes: []})],
    ['a node key that is not a MAC', (body) => ({...body, nodes: {nope: {}}})],
    [
      'a node without parents',
      (body) => ({...body, nodes: {[EXTENDER]: {parent: '', since: 0, recent: {samples: 0}}}}),
    ],
    [
      'a parent with negative minutes',
      (body) => ({
        ...body,
        nodes: {
          [EXTENDER]: {
            parent: '',
            since: 0,
            recent: {samples: 0},
            parents: [{mac: OTHER, minutes: -1, lastUsedAt: 0}],
          },
        },
      }),
    ],
    ['a non-finite since', (body) => ({...body, since: 'yesterday'})],
  ])('rejects %s', (_name, mutate) => {
    expect(() => decodeParentHistory(mutate(answer()))).toThrow(MwsApiParseError);
  });
});

describe('fetchParentHistory', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a missing backend as extra features off, without a request', async () => {
    await expect(fetchParentHistory(null)).resolves.toEqual({kind: 'extra-features-off'});
  });

  it('reads the history route as JSON', async () => {
    const backend = createTestBackend({history: answer()});
    const result = await fetchParentHistory(backend);

    expect(result.kind).toBe('loaded');
    expect(result.kind === 'loaded' && result.history.events).toHaveLength(2);
    expect(backend.calls.map((call) => `${call.kind}:${call.id}`)).toEqual(['call:history']);
  });

  it.each([
    ['disabled', testBackendErrors.disabled('history')],
    ['not approved', testBackendErrors.notApproved('history')],
    ['incompatible', testBackendErrors.incompatible('history')],
    ['blocked', testBackendErrors.blocked('history')],
  ])('reports a %s backend as extra features off', async (_name, error) => {
    await expect(fetchParentHistory(createTestBackend({history: error}))).resolves.toEqual({
      kind: 'extra-features-off',
    });
  });

  it.each([
    ['starting', testBackendErrors.starting('history')],
    ['in maintenance', testBackendErrors.maintenance('history')],
  ])('reports a backend that is %s as a starting history', async (_name, error) => {
    await expect(fetchParentHistory(createTestBackend({history: error}))).resolves.toEqual({
      kind: 'loaded',
      history: {state: 'starting', since: null, events: [], nodes: new Map()},
    });
  });

  it.each([
    ['a route error', testBackendErrors.badGateway('history')],
    ['a stopped or restarting backend, which a later read may find running', testBackendErrors.unavailable('history')],
    ['an HTTP error', new Response('nope', {status: 500})],
    ['a malformed answer', {state: 'ok'}],
    ['a text answer', 'not json'],
  ])('reports %s as an error', async (_name, reply) => {
    await expect(fetchParentHistory(createTestBackend({history: reply}))).resolves.toEqual({kind: 'error'});
  });

  it('gives up on a request that does not answer in time', async () => {
    const backend = createTestBackend({history: () => new Promise<never>(() => undefined)});
    let settled = false;
    const result = fetchParentHistory(backend, {timeoutMs: 50}).then((outcome) => {
      settled = true;

      return outcome;
    });

    await vi.advanceTimersByTimeAsync(49);

    expect(backend.calls).toHaveLength(1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toEqual({kind: 'error'});
  });

  it('stops when the caller aborts, and reports an error', async () => {
    const backend = createTestBackend({history: () => new Promise<never>(() => undefined)});
    const controller = new AbortController();
    const result = fetchParentHistory(backend, {signal: controller.signal});

    controller.abort(new Error('closed'));

    await expect(result).resolves.toEqual({kind: 'error'});
  });
});
