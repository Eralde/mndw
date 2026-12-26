import {snapshotQueries} from '@rci-tools/interfaces';
import {delay, firstValueFrom} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {LIVE_SNAPSHOT_QUERIES, configSnapshotQueries, isDslDevice} from './interfaces-queries.js';
import {
  ANSWERED,
  BATCH_MS,
  ERROR_STATUS,
  FakeDevice,
  type Harness,
  IPOE,
  IPVC,
  LAST_CHANGE,
  MODE,
  POLL_MS,
  SC,
  SHOW,
  START,
  defaultDevice,
  disposers,
  read,
  settle,
  setup,
} from './interfaces-test-harness.js';
import {InterfaceReadError} from './interfaces.service.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }

  vi.useRealTimers();
});

// The host's items carry no group: it is the list they sit in.
const withoutGroup = ({group: _group, ...item}: {group: string}): object => item;

describe('query lists', () => {
  it.each([
    {name: 'no DSL component', components: []},
    {name: 'dsl', components: ['dsl']},
    {name: 'usbdsl in capitals', components: ['USBDSL']},
  ])('match the package recipe: $name', ({components}) => {
    // The package looks a lowercase name up among the keys it is given.
    const runtime = {
      mode: 'router',
      features: {},
      components: Object.fromEntries(components.map((component) => [component.toLowerCase(), true])),
    };
    const recipe = snapshotQueries(runtime);
    const dsl = isDslDevice(components);

    // The whole item, `data` included: the live query must keep asking for `details`.
    expect(LIVE_SNAPSHOT_QUERIES).toEqual(recipe.filter((query) => query.group === 'live').map(withoutGroup));
    expect(configSnapshotQueries(dsl)).toEqual(recipe.filter((query) => query.group === 'config').map(withoutGroup));
  });
});

describe('a full read', () => {
  it.each([
    {name: 'without DSL', components: [] as string[], ipvc: null, paths: [SHOW, SC, IPOE, LAST_CHANGE]},
    {name: 'on a DSL device', components: ['dsl'], ipvc: {Vc0: {vlan: 5}}, paths: [SHOW, SC, IPOE, IPVC, LAST_CHANGE]},
  ])('builds the whole set from one request $name', async ({components, ipvc, paths}) => {
    const {service, device} = setup({components});
    const replies = await read(service);

    expect(device.modePosts).toHaveLength(1);
    expect(device.posts).toHaveLength(1);
    expect([...(device.posts[0]?.paths ?? [])].sort()).toEqual([...paths].sort());
    expect(device.posts[0]?.body).toContainEqual({show: {interface: {details: 'yes'}}});
    expect(replies).toEqual({
      show: {Bridge0: {state: 'up'}},
      sc: {Bridge0: {description: 'home'}},
      ipoe: {ISP: {via: 'x'}},
      ipvc,
      mode: 'router',
      readAt: ANSWERED,
      configReadAt: ANSWERED,
      configChecksum: 'c1',
    });
    expect(service.replies).toBe(replies);
  });

  it('is followed by live reads that keep the configuration times', async () => {
    const {service, device} = setup();
    const first = await read(service);

    vi.setSystemTime(START + 2_000);
    device.set(SHOW, {Bridge0: {state: 'down'}});

    const second = await read(service);

    expect(second.show).toEqual({Bridge0: {state: 'down'}});
    expect(second.readAt).toBe(START + 2_000 + BATCH_MS);
    expect(second.configReadAt).toBe(first.configReadAt);
    expect(second.configChecksum).toBe('c1');
    expect(second.sc).toBe(first.sc);
  });
});

describe('the device mode', () => {
  const noIpoe = [SHOW, SC, LAST_CHANGE].sort();

  it.each([
    {name: 'without DSL', components: [] as string[], ipvc: null},
    {name: 'on a DSL device', components: ['dsl'], ipvc: {}},
  ])('keeps ipoe and ipvc out of the requests outside router mode, and publishes the set: $name', async (
    {components, ipvc},
  ) => {
    const device = defaultDevice();

    device.set(MODE, {active: 'extender', selected: 'extender'});
    // A device outside router mode refuses these commands.
    device.set(IPOE, ERROR_STATUS);
    device.set(IPVC, ERROR_STATUS);

    const {service} = setup({components, device});
    const replies = await read(service);

    expect(device.posts.flatMap((post) => post.paths)).not.toContain(IPOE);
    expect(device.posts.flatMap((post) => post.paths)).not.toContain(IPVC);
    expect([...(device.posts[0]?.paths ?? [])].sort()).toEqual(noIpoe);
    expect(replies).toMatchObject({sc: {Bridge0: {description: 'home'}}, ipoe: {}, ipvc, mode: 'extender'});
  });

  it('keeps ipoe and ipvc out of a configuration read outside router mode', async () => {
    const device = defaultDevice();

    device.set(MODE, {active: 'extender', selected: 'extender'});

    const harness = setup({components: ['dsl'], device});

    await read(harness.service);
    harness.listen();

    device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});
    device.set(SC, {Bridge0: {description: 'changed'}});
    await settle(POLL_MS * 2);

    expect(device.postsWith(SC)).toBe(2);
    expect(device.postsWith(IPOE)).toBe(0);
    expect(device.postsWith(IPVC)).toBe(0);
    expect(harness.service.replies?.sc).toEqual({Bridge0: {description: 'changed'}});
  });
});

describe('the device mode read', () => {
  it('is read once per session, and a new session reads it again', async () => {
    const device = defaultDevice();
    const harness = setup({device});

    await read(harness.service);

    // A new key makes the next read send a configuration read of its own.
    device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});
    await read(harness.service);

    expect(device.postsWith(SC)).toBe(2);
    expect(device.modePosts).toHaveLength(1);

    harness.endSession();
    device.set(MODE, {active: 'extender', selected: 'extender'});

    device.posts.length = 0;

    const replies = await read(harness.service);

    expect(device.modePosts).toHaveLength(2);
    expect(device.postsWith(IPOE)).toBe(0);
    expect(replies.mode).toBe('extender');
  });

  it.each([
    {name: 'full read', primed: false},
    {name: 'configuration read', primed: true},
  ])('is read again after a failed $name', async ({primed}) => {
    const device = defaultDevice();
    const {service} = setup({device});

    if (primed) {
      await read(service);

      device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});
    }

    device.set(SC, ERROR_STATUS);

    await expect(read(service)).rejects.toBeInstanceOf(InterfaceReadError);

    // The device changed its mode meanwhile and answers the new one.
    device.set(SC, {Bridge0: {description: 'home'}});
    device.set(MODE, {active: 'extender', selected: 'extender'});

    expect((await read(service)).mode).toBe('extender');
    expect(device.modePosts).toHaveLength(2);
  });

  it('is read again after a failed mode read', async () => {
    const device = defaultDevice();

    device.set(MODE, ERROR_STATUS);

    const {service} = setup({device});

    await expect(read(service)).rejects.toBeInstanceOf(InterfaceReadError);

    device.set(MODE, {active: 'router', selected: 'router'});

    expect((await read(service)).mode).toBe('router');
    expect(device.modePosts).toHaveLength(2);
  });
});

describe('the replies handed out', () => {
  it('are frozen, and a plugin keeps its own copy of a reply that shared the batch', async () => {
    const {service, rci} = setup();
    const pluginReply = firstValueFrom(rci.queue({path: SHOW, data: {details: 'yes'}}));
    const replies = await read(service);
    const plugin = (await pluginReply) as Record<string, unknown>;

    expect(Object.isFrozen(replies)).toBe(true);
    expect(Object.isFrozen(replies.show)).toBe(true);
    expect(Object.isFrozen(replies.show.Bridge0)).toBe(true);
    expect(Object.isFrozen(replies.sc)).toBe(true);
    expect(plugin).toEqual(replies.show);
    expect(plugin).not.toBe(replies.show);
    expect(Object.isFrozen(plugin)).toBe(false);
    expect(() => {
      plugin.added = true;
    }).not.toThrow();
  });
});

describe('refresh', () => {
  it('serves the live state within maxAgeMs without a request, and reads it again past it', async () => {
    const {service, device} = setup();

    await read(service, {maxAgeMs: 1_000});
    vi.setSystemTime(START + 500);

    const within = await read(service, {maxAgeMs: 1_000});

    expect(device.posts).toHaveLength(1);
    expect(within.readAt).toBe(ANSWERED);

    vi.setSystemTime(START + 1_500);
    await read(service, {maxAgeMs: 1_000});

    expect(device.posts).toHaveLength(2);
    expect(device.posts[1]?.paths.sort()).toEqual([SHOW, LAST_CHANGE].sort());
  });

  it('sends one request for callers that arrive during one read, and they get the same object', async () => {
    const {service, device} = setup();
    const first = service.refresh();
    const second = service.refresh();

    await settle();

    expect(await first).toBe(await second);
    expect(device.posts).toHaveLength(1);
  });

  it('lets a caller abort without stopping the read for the other one', async () => {
    const {service, device} = setup();
    const controller = new AbortController();
    const aborted = service.refresh({signal: controller.signal});
    const other = service.refresh();
    const rejection = expect(aborted).rejects.toMatchObject({name: 'AbortError'});

    controller.abort();
    await rejection;
    await settle();

    expect((await other).mode).toBe('router');
    expect(device.posts).toHaveLength(1);
  });

  it('reads the live state only while the saved configuration key stays the same', async () => {
    const {service, device} = setup();

    await read(service);
    await read(service);
    await read(service);

    expect(device.posts).toHaveLength(3);
    expect(device.postsWith(SC)).toBe(1);
  });
});

describe('a failed read', () => {
  it('rejects a failed first read', async () => {
    const {service, device} = setup();

    device.set(SC, ERROR_STATUS);

    await expect(read(service)).rejects.toBeInstanceOf(InterfaceReadError);
    expect(service.replies).toBeNull();
  });

  it('rejects a failed follow-up read, keeps the last set and makes the next read a full one', async () => {
    const {service, device, listen, emitted} = setup();
    const good = await read(service);

    listen();
    device.set(LAST_CHANGE, {date: 'd1', checksum: 'c2'});
    device.set(SC, ERROR_STATUS);

    await expect(read(service)).rejects.toBeInstanceOf(InterfaceReadError);
    expect(service.replies).toBe(good);
    expect(emitted).toEqual([good]);

    device.set(SC, {Bridge0: {description: 'again'}});

    const next = await read(service, {maxAgeMs: 60_000});

    expect(next.sc).toEqual({Bridge0: {description: 'again'}});
    expect(next.configChecksum).toBe('c2');
  });
});

describe('a changed saved-configuration key', () => {
  const sources = ['live read', 'poll'] as const;
  const fields = [
    {field: 'checksum', key: {date: 'd1', checksum: 'c2'}},
    {field: 'date', key: {date: 'd2', checksum: 'c1'}},
  ];

  const trigger = async (harness: Harness, source: (typeof sources)[number]): Promise<void> => {
    if (source === 'live read') {
      await read(harness.service);
    } else {
      await settle(POLL_MS * 2 + BATCH_MS * 4);
    }
  };

  it.each(sources.flatMap((source) => fields.map((entry) => ({source, ...entry}))))(
    'starts one configuration read: $source, new $field',
    async ({source, key}) => {
      const harness = setup();
      const {service, device, emitted} = harness;
      const first = await read(service);

      harness.listen();
      expect(emitted).toEqual([first]);

      // Same content under a new key: nothing new to show, the visible object stays.
      device.set(LAST_CHANGE, key);
      await trigger(harness, source);

      expect(device.postsWith(SC)).toBe(2);
      expect(service.replies?.sc).toBe(first.sc);

      if (source === 'poll') {
        expect(emitted).toHaveLength(1);
        expect(service.replies).toBe(first);
      } else {
        expect(emitted).toHaveLength(2);
      }

      // New content under another key: one more configuration read and a new object.
      const before = emitted.length;

      device.set(LAST_CHANGE, {date: 'd9', checksum: 'c9'});
      device.set(SC, {Bridge0: {description: 'changed'}});
      await trigger(harness, source);

      expect(device.postsWith(SC)).toBe(3);
      expect(emitted).toHaveLength(before + 1);
      expect(service.replies?.sc).toEqual({Bridge0: {description: 'changed'}});
      expect(service.replies?.configChecksum).toBe('c9');
    },
  );
});

describe('a refresh that finds a changed key', () => {
  it('waits for the configuration and answers once with the new live and configuration parts', async () => {
    const {service, device, listen, emitted} = setup();

    await read(service);
    listen();
    device.set(SHOW, {Bridge0: {state: 'down'}});
    device.set(SC, {Bridge0: {description: 'changed'}});
    device.set(LAST_CHANGE, {date: 'd1', checksum: 'c2'});

    const replies = await read(service);

    expect(replies.show).toEqual({Bridge0: {state: 'down'}});
    expect(replies.sc).toEqual({Bridge0: {description: 'changed'}});
    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toBe(replies);
  });
});

const pollsOf = (device: FakeDevice): number => {
  return device.posts.filter((post) => post.paths.length === 1 && post.paths[0] === LAST_CHANGE).length;
};

describe('the last-change poller', () => {
  it('runs while somebody subscribes, and a read after the last unsubscribe is a full one', async () => {
    const {service, device, listen} = setup();

    await read(service);
    await settle(POLL_MS * 5);
    expect(pollsOf(device)).toBe(0);

    const subscription = listen();

    await settle(POLL_MS * 3 + 1);

    const polls = pollsOf(device);

    expect(polls).toBeGreaterThan(0);

    subscription.unsubscribe();
    await settle(POLL_MS * 5);

    expect(pollsOf(device)).toBe(polls);

    await read(service, {maxAgeMs: 60_000});

    expect(device.postsWith(SC)).toBe(2);
  });

  it('skips a tick when a read brought show last-change within the period', async () => {
    const {service, device, listen} = setup();

    await read(service);
    listen();
    await settle(POLL_MS * 0.6);
    await read(service);
    await settle(POLL_MS * 0.5);

    expect(pollsOf(device)).toBe(0);

    await settle(POLL_MS);

    expect(pollsOf(device)).toBe(1);
  });

  it('does not send a poll again when a priority task preempts the queue meanwhile', async () => {
    const {service, device, listen, rci} = setup();

    await read(service);
    listen();

    const release = device.holdNext();

    await settle(POLL_MS + 1);
    expect(pollsOf(device)).toBe(1);

    const priority = firstValueFrom(rci.queue({path: 'show.system'}, {isPriorityTask: true}));

    await settle();
    release();
    await priority;

    expect(pollsOf(device)).toBe(1);
  });
});

describe('the configuration key stream', () => {
  it('emits a checksum-only change and keeps the existing poller alive only while subscribed', async () => {
    const {service, device} = setup();
    const initial = await read(service);
    const keys: Array<{readonly checksum: string; readonly date: string}> = [];
    const subscription = service.configKey$.subscribe((key) => keys.push(key));

    expect(keys).toEqual([{checksum: 'c1', date: 'd1'}]);

    const repliesSubscription = service.replies$.subscribe();

    repliesSubscription.unsubscribe();

    await settle(POLL_MS * 2 + 1);

    const pollsBeforeChange = pollsOf(device);

    expect(pollsBeforeChange).toBeGreaterThan(0);
    expect(keys).toHaveLength(1);

    device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});
    await settle(POLL_MS * 2 + BATCH_MS * 4);

    expect(keys).toEqual([
      {checksum: 'c1', date: 'd1'},
      {checksum: 'c2', date: 'd2'},
    ]);
    expect(service.replies).toBe(initial);

    subscription.unsubscribe();

    const stoppedAt = pollsOf(device);

    await settle(POLL_MS * 3);

    expect(pollsOf(device)).toBe(stoppedAt);
  });
});

describe('joining config-key subscribers', () => {
  it('gives a joining subscriber the key already detected while its config read is in flight', async () => {
    const {service, device} = setup();

    await read(service);

    const firstKeys: Array<{readonly checksum: string; readonly date: string}> = [];
    const firstSubscription = service.configKey$.subscribe((key) => firstKeys.push(key));
    let holdConfigRead = false;
    const configReadGate: {release: (() => void) | null} = {release: null};

    device.onPost(
      SC,
      () => {
        if (holdConfigRead) {
          holdConfigRead = false;
          configReadGate.release = device.holdNext({snapshot: true});
        }
      },
    );

    holdConfigRead = true;

    device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});

    await settle(POLL_MS * 2 + BATCH_MS * 4);

    expect(configReadGate.release).not.toBeNull();

    const joiningKeys: Array<{readonly checksum: string; readonly date: string}> = [];
    const joiningSubscription = service.configKey$.subscribe((key) => joiningKeys.push(key));

    expect(joiningKeys).toEqual([{checksum: 'c2', date: 'd2'}]);

    const release = configReadGate.release;

    if (release === null) {
      throw new Error('Expected the config read to be held.');
    }

    release();
    await settle(BATCH_MS * 4);

    expect(joiningKeys).toEqual([{checksum: 'c2', date: 'd2'}]);
    expect(firstKeys).toEqual([
      {checksum: 'c1', date: 'd1'},
      {checksum: 'c2', date: 'd2'},
    ]);

    joiningSubscription.unsubscribe();
    firstSubscription.unsubscribe();
  });
});

describe('stale config-key polling', () => {
  it('keeps polling a stale cache while config-key subscribers still need changes', async () => {
    const {service, device} = setup();

    await read(service);

    const subscription = service.configKey$.subscribe();

    device.failNext(new Error('temporary transport failure'));
    await settle(POLL_MS * 2);

    const pollsAfterFailure = pollsOf(device);

    await settle(POLL_MS * 2);

    expect(pollsAfterFailure).toBeGreaterThan(0);
    expect(pollsOf(device)).toBeGreaterThan(pollsAfterFailure);

    subscription.unsubscribe();

    const stoppedAt = pollsOf(device);

    await settle(POLL_MS * 2);

    expect(pollsOf(device)).toBe(stoppedAt);
  });
});

describe('the last-change poll cadence', () => {
  it('polls on every tick even when each reply takes a while', async () => {
    const {service, device, listen} = setup();
    const post = device.post.bind(device);

    await read(service);

    device.post = (url, data) => post(url, data).pipe(delay(POLL_MS * 0.4));

    listen();

    // Ticks at 0 (skipped: the read just brought the key) and 1..9 periods: nine polls, none lost to a late reply.
    await settle(POLL_MS * 9.5);

    expect(pollsOf(device)).toBe(9);
  });
});

describe('a cache the poller cannot trust', () => {
  it('is marked stale when a poll fails, so the next read is a full one', async () => {
    const {service, device, listen, emitted} = setup();

    await read(service);
    listen();
    device.failNext(new Error('router unreachable'));
    await settle(POLL_MS + 1);

    expect(pollsOf(device)).toBe(1);
    expect(emitted).toHaveLength(1);

    await read(service, {maxAgeMs: 60_000});

    expect(device.postsWith(SC)).toBe(2);
  });

  it('is turned off for good when a poll reply has no checksum', async () => {
    const {service, device, listen} = setup();

    await read(service);
    listen();
    device.set(LAST_CHANGE, {date: 'd2'});
    await settle(POLL_MS + 1);

    const polls = pollsOf(device);

    await settle(POLL_MS * 5);
    expect(pollsOf(device)).toBe(polls);

    device.set(LAST_CHANGE, {date: 'd3', checksum: 'c3'});
    await read(service);
    await read(service);

    expect(device.postsWith(SC)).toBe(3);
  });

  it('works without a checksum from the first read on', async () => {
    const {service, device, listen} = setup();

    device.set(LAST_CHANGE, {...ERROR_STATUS});

    const first = await read(service);

    listen();
    await settle(POLL_MS * 5);

    expect(first.configChecksum).toBeNull();
    expect(first.mode).toBe('router');
    expect(pollsOf(device)).toBe(0);

    await read(service);

    expect(device.postsWith(SC)).toBe(2);
  });
});

describe('the end of the session', () => {
  it('stops the poller and drops the cache, so the next read is a full one', async () => {
    const {service, device, listen, endSession, emitted} = setup();

    await read(service);
    listen();
    endSession();

    expect(service.replies).toBeNull();

    const polls = device.posts.length;

    await settle(POLL_MS * 5);
    expect(device.posts).toHaveLength(polls);

    const fresh = await read(service, {maxAgeMs: 60_000});

    expect(device.postsWith(SC)).toBe(2);
    expect(service.replies).toBe(fresh);
    expect(emitted).toHaveLength(2);
  });

  it('rejects a read waiting for its batch with an AbortError and sends nothing', async () => {
    const {service, device, endSession} = setup();
    const pending = service.refresh();
    const rejection = expect(pending).rejects.toMatchObject({name: 'AbortError'});

    endSession();
    await rejection;
    await settle(POLL_MS);

    expect(device.posts).toHaveLength(0);
    expect(service.replies).toBeNull();
  });
});
