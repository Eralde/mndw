import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {InterfaceReplies} from '@mndw/sdk';
import {BehaviorSubject, EMPTY, Observable, Subject, throwError} from 'rxjs';
import type {InterfaceConfigKey, InterfacesService} from '../../interfaces/interfaces.service.js';
import {
  BATCH_MS,
  ERROR_STATUS,
  type Harness,
  LAST_CHANGE,
  POLL_MS,
  SAVE,
  SC,
  WRITE_OK,
  disposers,
  read,
  settle,
  setup,
} from '../../interfaces/interfaces-test-harness.js';
import {
  DEFAULT_POLICY_REPLY,
  HOST_REPLY,
  INTERFACE_REPLIES,
  POLICY_REPLY,
  SEGMENT_REPLY,
} from './fixtures/policy-replies.js';
import {createPoliciesService} from './policies.service.js';

const POLICY_PATH = 'show.sc.ip.policy';
const POLICY_PATHS = [
  POLICY_PATH,
  'show.sc.ip.hotspot.host',
  'show.sc.ip.hotspot.policy',
  'show.sc.ip.hotspot.default-policy',
];
const POLICY_PATH_SET = new Set<string>(POLICY_PATHS);

function setPolicyReplies(harness: Harness): void {
  harness.device.set(POLICY_PATHS[0] ?? '', POLICY_REPLY);
  harness.device.set(POLICY_PATHS[1] ?? '', HOST_REPLY);
  harness.device.set(POLICY_PATHS[2] ?? '', SEGMENT_REPLY);
  harness.device.set(POLICY_PATHS[3] ?? '', DEFAULT_POLICY_REPLY);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose();
  }

  vi.useRealTimers();
});

describe('the policies service batch read', () => {
  it('shares one ordered batched read between subscribers', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    await read(harness.service);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const firstSnapshots: unknown[] = [];
    const secondSnapshots: unknown[] = [];
    const first = service.snapshot$.subscribe((snapshot) => firstSnapshots.push(snapshot));
    const second = service.snapshot$.subscribe((snapshot) => secondSnapshots.push(snapshot));

    await settle();

    const policyPosts = harness.device.posts.filter((post) => post.paths.includes(POLICY_PATH));

    expect(policyPosts).toHaveLength(1);
    expect(
      policyPosts.map((post) => post.paths.filter((path) => POLICY_PATH_SET.has(path))),
    ).toEqual([POLICY_PATHS]);
    expect(secondSnapshots).toHaveLength(firstSnapshots.length);
    expect(firstSnapshots).toHaveLength(1);
    firstSnapshots.forEach((snapshot, index) => {
      expect(secondSnapshots[index]).toBe(snapshot);
    });

    first.unsubscribe();
    second.unsubscribe();
  });
});

describe('policy connections', () => {
  it('keeps a batched interface read and policy read in their original order', async () => {
    const harness = setup();

    harness.device.set(SC, INTERFACE_REPLIES.sc);
    setPolicyReplies(harness);

    const interfacesRead = harness.service.refresh();

    await vi.advanceTimersByTimeAsync(BATCH_MS);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const snapshots: Array<{readonly connections: readonly string[] | null}> = [];
    const subscription = service.snapshot$.subscribe((snapshot) => snapshots.push(snapshot));

    await settle();
    await interfacesRead;

    expect(harness.device.postsWith(POLICY_PATH)).toBe(2);
    expect(snapshots.map((snapshot) => snapshot.connections)).toEqual([
      null,
      ['GigabitEthernet1', 'WifiMaster0/WifiStation0', 'MwsMobile10'],
      ['GigabitEthernet1', 'WifiMaster0/WifiStation0', 'MwsMobile10'],
    ]);

    subscription.unsubscribe();
  });

  it('loads connections and re-reads for a policies-only subscriber when the first key arrives', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set(SC, INTERFACE_REPLIES.sc);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const snapshots: Array<{readonly connections: readonly string[] | null}> = [];
    const subscription = service.snapshot$.subscribe((snapshot) => snapshots.push(snapshot));

    await settle();

    expect(snapshots.at(-1)?.connections).toEqual([
      'GigabitEthernet1',
      'WifiMaster0/WifiStation0',
      'MwsMobile10',
    ]);
    expect(harness.device.postsWith(POLICY_PATH)).toBe(2);
    expect(harness.device.postsWith(SC)).toBe(1);
    expect(Object.isFrozen(service.snapshot)).toBe(true);
    expect(Object.isFrozen(service.snapshot?.connections)).toBe(true);

    subscription.unsubscribe();
  });
});

describe('policy checksum ownership', () => {
  it('keeps configChecksum attached to the policy data during an interface cache update', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set(SC, INTERFACE_REPLIES.sc);

    const initialReplies = await read(harness.service);
    let currentReplies = initialReplies;
    const configKeys = new BehaviorSubject<InterfaceConfigKey>({checksum: 'c1', date: 'd1'});
    const interfaceReplies = new BehaviorSubject<InterfaceReplies>(initialReplies);
    const interfaces = {
      get replies(): InterfaceReplies {
        return currentReplies;
      },
      get configKey(): InterfaceConfigKey {
        return configKeys.value;
      },
      configKey$: configKeys.asObservable(),
      replies$: interfaceReplies.asObservable(),
      refresh: vi.fn(() => Promise.resolve(currentReplies)),
    } as unknown as InterfacesService;
    const service = createPoliciesService({rci: harness.rci, interfaces});
    const firstRead = service.refresh();

    await settle();
    await firstRead;

    const subscription = service.snapshot$.subscribe();

    configKeys.next({checksum: 'c2', date: 'd2'});

    currentReplies = {
      ...initialReplies,
      sc: {
        ...initialReplies.sc,
        'GigabitEthernet1': {ip: {global: {order: 1}}},
        'WifiMaster0/WifiStation0': {ip: {global: {order: 0}}},
      },
      configChecksum: 'c2',
    };

    interfaceReplies.next(currentReplies);

    expect(service.snapshot?.connections).toEqual([
      'WifiMaster0/WifiStation0',
      'GigabitEthernet1',
      'MwsMobile10',
    ]);
    expect(service.snapshot?.configChecksum).toBe('c1');

    await settle();

    expect(service.snapshot?.configChecksum).toBe('c2');

    subscription.unsubscribe();
  });
});

describe('policy refresh subscriptions', () => {
  it('re-reads on a config key change while subscribed', async () => {
    const harness = setup();

    harness.device.set(SC, INTERFACE_REPLIES.sc);
    setPolicyReplies(harness);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const seen: string[] = [];
    const subscription = service.snapshot$.subscribe((snapshot) => {
      seen.push(snapshot.policies?.[0]?.label ?? 'missing');
    });

    await settle();

    expect(harness.device.postsWith(POLICY_PATH)).toBe(2);
    expect(service.snapshot?.connections).toEqual([
      'GigabitEthernet1',
      'WifiMaster0/WifiStation0',
      'MwsMobile10',
    ]);

    harness.device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});
    harness.device.set(
      POLICY_PATH,
      {
        Policy0: {
          ...POLICY_REPLY.Policy0,
          description: 'Test A2',
        },
      },
    );
    await settle(POLL_MS * 2 + BATCH_MS * 5);

    expect(harness.device.postsWith(POLICY_PATH)).toBe(3);
    expect(seen).toContain('Test A2');

    subscription.unsubscribe();
  });
});

describe('first policy read refreshes', () => {
  it('re-reads after a config key changes during the first policy read', async () => {
    const harness = setup();

    await read(harness.service);
    setPolicyReplies(harness);

    const keyChanges = new Subject<InterfaceConfigKey>();
    const currentReplies = harness.service.replies;
    const interfaces = {
      get replies(): typeof currentReplies {
        return currentReplies;
      },
      get configKey(): InterfaceConfigKey {
        return {checksum: 'c1', date: 'd1'};
      },
      configKey$: new Observable<InterfaceConfigKey>((subscriber) => {
        subscriber.next({checksum: 'c1', date: 'd1'});

        return keyChanges.subscribe(subscriber);
      }),
      replies$: new Observable((subscriber) => {
        if (currentReplies !== null) {
          subscriber.next(currentReplies);
        }

        return new Subject().subscribe(subscriber);
      }),
      refresh: vi.fn(() => Promise.resolve(currentReplies)),
    } as unknown as InterfacesService;

    const service = createPoliciesService({rci: harness.rci, interfaces});
    const seen: string[] = [];
    const subscription = service.snapshot$.subscribe((snapshot) => {
      seen.push(snapshot.policies?.[0]?.label ?? 'missing');
    });

    const release = harness.device.holdNext({snapshot: true});

    await settle();

    expect(harness.device.postsWith(POLICY_PATH)).toBe(1);

    keyChanges.next({date: 'd2', checksum: 'c2'});
    harness.device.set(
      POLICY_PATH,
      {
        Policy0: {
          ...POLICY_REPLY.Policy0,
          description: 'Test A2',
        },
      },
    );

    release();
    await settle();

    expect(harness.device.postsWith(POLICY_PATH)).toBe(2);
    expect(seen).toContain('Test A2');

    subscription.unsubscribe();
  });
});

describe('policy subscriber cleanup', () => {
  it('does not re-read policies without policy subscribers while the interface poller stays active', async () => {
    const harness = setup();

    harness.device.set(SC, INTERFACE_REPLIES.sc);
    setPolicyReplies(harness);
    await read(harness.service);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const policySubscription = service.snapshot$.subscribe();

    await settle();

    const interfaceSubscription = harness.service.replies$.subscribe();

    policySubscription.unsubscribe();

    const policiesRead = harness.device.postsWith(POLICY_PATH);
    const pollsAtEnd = harness.device.posts.filter((post) => post.paths.length === 1 && post.paths[0] === LAST_CHANGE)
      .length;

    harness.device.set(LAST_CHANGE, {date: 'd3', checksum: 'c3'});
    await settle(POLL_MS * 3);

    expect(harness.device.postsWith(POLICY_PATH)).toBe(policiesRead);
    expect(harness.device.posts.filter((post) => post.paths.length === 1 && post.paths[0] === LAST_CHANGE).length)
      .toBeGreaterThan(pollsAtEnd);

    interfaceSubscription.unsubscribe();
  });
});

describe('policy read and write errors', () => {
  it('takes a waiting policy read out of the RCI queue when the session ends', async () => {
    const harness = setup();

    setPolicyReplies(harness);

    const session = new AbortController();
    const service = createPoliciesService({
      rci: harness.rci,
      interfaces: harness.service,
      getSessionSignal: () => session.signal,
    });
    const refreshing = service.refresh();

    session.abort();

    await expect(refreshing).rejects.toMatchObject({name: 'AbortError'});

    await settle();

    expect(harness.device.postsWith(POLICY_PATH)).toBe(0);
  });

  it('rejects device read failures with only the RCI path and index', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set(POLICY_PATHS[0] ?? '', ERROR_STATUS);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const outcome = service.refresh().then(
      () => ({kind: 'resolved' as const}),
      (error: unknown) => ({kind: 'rejected' as const, error}),
    );

    await settle();

    const result = await outcome;

    expect(result.kind).toBe('rejected');

    if (result.kind === 'rejected') {
      expect(result.error).toMatchObject({name: 'PolicyReadError', path: 'show sc ip policy', index: 0});
      expect((result.error as Error).message).not.toContain('aa:bb:cc:dd:ee:01');
    }

    expect(service.snapshot).toBeNull();
  });

  it('executes a policy write with one trailing save, then re-reads the snapshot', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set('ip.policy', WRITE_OK);
    harness.device.set(SAVE, WRITE_OK);
    harness.device.onPost('ip.policy', () => harness.device.set(POLICY_PATH, {}));

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const execute = vi.spyOn(harness.rci, 'execute');
    const applying = service.apply([{kind: 'delete', id: 'Policy0'}]);

    await settle();

    await expect(applying).resolves.toMatchObject({kind: 'written', unconfirmed: []});

    const writePost = harness.device.posts.find((post) => post.paths.includes('ip.policy'));

    expect(execute).toHaveBeenCalledTimes(1);
    expect(writePost?.paths).toEqual(['ip.policy', SAVE]);
    expect(service.snapshot?.policies).toEqual([]);
  });
});

describe('policy write error compatibility', () => {
  it('cancels a policy write that is waiting for its RCI answer when the session ends', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    await read(harness.service);

    const session = new AbortController();
    const service = createPoliciesService({
      rci: harness.rci,
      interfaces: harness.service,
      getSessionSignal: () => session.signal,
    });
    const initial = service.refresh();

    await settle();
    await initial;

    const release = harness.device.holdNext({snapshot: true});
    const applying = service.apply([{kind: 'delete', id: 'Policy0'}]);

    await settle();

    const write = harness.device.posts.find((post) => post.paths.includes('ip.policy'));

    expect(write?.aborted).toBe(false);

    session.abort();

    await expect(applying).rejects.toMatchObject({name: 'AbortError'});
    expect(write?.aborted).toBe(true);

    release();
  });

  it('keeps empty and non-Error policy write failures recognizable', async () => {
    const emptyHarness = setup();

    setPolicyReplies(emptyHarness);

    const emptyService = createPoliciesService({rci: emptyHarness.rci, interfaces: emptyHarness.service});
    const emptyInitial = emptyService.refresh();

    await settle();
    await emptyInitial;
    vi.spyOn(emptyHarness.rci, 'execute').mockReturnValueOnce(EMPTY as never);

    const emptyWrite = emptyService.apply([{kind: 'delete', id: 'Policy0'}]);

    await settle();
    await expect(emptyWrite).rejects.toMatchObject({
      code: 'NO_ANSWER',
      cause: {message: 'Policy write returned no result.'},
    });

    const failedHarness = setup();

    setPolicyReplies(failedHarness);

    const failedService = createPoliciesService({rci: failedHarness.rci, interfaces: failedHarness.service});
    const failedInitial = failedService.refresh();

    await settle();
    await failedInitial;
    vi.spyOn(failedHarness.rci, 'execute').mockReturnValueOnce(throwError(() => 'offline') as never);

    const failedWrite = failedService.apply([{kind: 'delete', id: 'Policy0'}]);

    await settle();
    await expect(failedWrite).rejects.toMatchObject({
      code: 'NO_ANSWER',
      cause: {message: 'Policy write failed.', cause: 'offline'},
    });
  });
});

describe('policy coordinator refresh state', () => {
  it('uses an explicit successful refresh to clear stale state after a failed post-write read', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set('ip.policy', WRITE_OK);
    harness.device.set(SAVE, WRITE_OK);
    harness.device.onPost('ip.policy', () => harness.device.set(POLICY_PATH, {}));

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const initial = service.refresh();

    await settle();
    await initial;

    const releaseWrite = harness.device.holdNext({snapshot: true});
    const deleting = service.apply([{kind: 'delete', id: 'Policy0'}]);

    await settle();
    harness.device.failNext(new Error('post-write read failed'));
    releaseWrite();
    await settle();
    await expect(deleting).resolves.toMatchObject({kind: 'written-not-reread'});

    const explicitRefresh = service.refresh();

    await settle();
    await explicitRefresh;

    const readCount = harness.device.postsWith(POLICY_PATH);
    const creating = service.apply([{
      kind: 'create',
      label: 'After refresh',
      multipath: false,
      auto: false,
      members: [{interface: 'GigabitEthernet1', included: false}],
    }]);

    await settle();
    await expect(creating).resolves.toMatchObject({kind: 'written'});

    expect(harness.device.postsWith(POLICY_PATH)).toBe(readCount + 1);
  });
});

describe('policy batch transport failures', () => {
  it('rejects a malformed batch reply and a transport error as read failures', async () => {
    const malformedHarness = setup();

    const malformedService = createPoliciesService({rci: malformedHarness.rci, interfaces: malformedHarness.service});
    const malformedQueue = vi.spyOn(malformedHarness.rci, 'queue').mockReturnValueOnce({
      subscribe: (observer: {next?: (value: unknown) => void; complete?: () => void}) => {
        observer.next?.({not: 'an array'});
        observer.complete?.();

        return {unsubscribe: () => {}} as never;
      },
    } as never);

    const malformedRead = malformedService.refresh();

    await settle();
    await expect(malformedRead).rejects.toMatchObject({
      name: 'PolicyReadError',
      path: 'show sc ip policy',
      index: 0,
    });
    expect(malformedService.snapshot).toBeNull();
    malformedQueue.mockRestore();

    const emptyHarness = setup();
    const emptyService = createPoliciesService({rci: emptyHarness.rci, interfaces: emptyHarness.service});
    const emptyQueue = vi.spyOn(emptyHarness.rci, 'queue').mockReturnValueOnce(EMPTY as never);
    const emptyRead = emptyService.refresh();

    await settle();
    await expect(emptyRead).rejects.toMatchObject({
      name: 'PolicyReadError',
      path: 'show sc ip policy',
      index: 0,
    });
    expect(emptyService.snapshot).toBeNull();
    emptyQueue.mockRestore();

    const transportHarness = setup();

    setPolicyReplies(transportHarness);

    transportHarness.device.failNext(new Error('offline'));

    const transportService = createPoliciesService({rci: transportHarness.rci, interfaces: transportHarness.service});
    const transportRead = transportService.refresh();

    await settle();
    await expect(transportRead).rejects.toMatchObject({
      name: 'PolicyReadError',
      path: 'show sc ip policy',
      index: 0,
    });
    expect(transportService.snapshot).toBeNull();
  });
});
