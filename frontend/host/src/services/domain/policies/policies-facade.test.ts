import {getEventListeners} from 'node:events';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PolicySnapshot} from '@mndw/sdk';
import {createPluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {type Harness, SAVE, WRITE_OK, disposers, settle, setup} from '../../interfaces/interfaces-test-harness.js';
import {DEFAULT_POLICY_REPLY, HOST_REPLY, POLICY_REPLY, SEGMENT_REPLY} from './fixtures/policy-replies.js';
import {createPoliciesFacade} from './policies-facade.js';
import {createPoliciesService} from './policies.service.js';

const POLICY_PATHS = [
  'show.sc.ip.policy',
  'show.sc.ip.hotspot.host',
  'show.sc.ip.hotspot.policy',
  'show.sc.ip.hotspot.default-policy',
];
const POLICY_PATH = POLICY_PATHS[0] ?? '';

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

describe('the policies facade of a plugin context', () => {
  it('is frozen, follows the shared snapshot, then keeps it and completes on context end', async () => {
    const harness = setup();

    setPolicyReplies(harness);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const lifetime = createPluginLifetime();
    const controller = new AbortController();
    const facade = createPoliciesFacade(service, lifetime, controller.signal);
    const seen: PolicySnapshot[] = [];
    let completed = false;

    expect(Object.isFrozen(facade)).toBe(true);
    expect(Object.getPrototypeOf(facade)).toBeNull();
    expect(facade.snapshot).toBeNull();

    facade.snapshot$.subscribe({next: (snapshot) => seen.push(snapshot), complete: () => (completed = true)});

    await settle();

    const first = seen.at(-1);

    expect(first?.policies?.[0]?.id).toBe('Policy0');
    expect(facade.snapshot).toBe(first);

    controller.abort();
    lifetime.end();

    harness.device.set(
      POLICY_PATH,
      {
        Policy0: {
          ...POLICY_REPLY.Policy0,
          description: 'Test A2',
        },
      },
    );

    const latest = service.refresh();

    await settle();
    await latest;

    expect(completed).toBe(true);
    expect(facade.snapshot).toBe(first);
    await expect(facade.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.apply([{kind: 'delete', id: 'Policy0'}])).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.save()).rejects.toMatchObject({name: 'AbortError'});
  });

  it('drops a queued apply when its plugin context ends', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set('ip.hotspot.host', WRITE_OK);
    harness.device.set(SAVE, WRITE_OK);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const initial = service.refresh();

    await settle();
    await initial;

    const firstLifetime = createPluginLifetime();
    const firstController = new AbortController();
    const firstFacade = createPoliciesFacade(service, firstLifetime, firstController.signal);
    const secondLifetime = createPluginLifetime();
    const secondController = new AbortController();
    const secondFacade = createPoliciesFacade(service, secondLifetime, secondController.signal);
    const releaseFirst = harness.device.holdNext({snapshot: true});
    const firstApplying = firstFacade.apply([
      {kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'deny'}},
    ]);
    const secondApplying = secondFacade.apply([
      {kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:02', choice: {kind: 'deny'}},
    ]);

    secondController.abort();
    secondLifetime.end();

    await expect(secondApplying).rejects.toMatchObject({name: 'AbortError'});

    releaseFirst();
    await settle();
    await expect(firstApplying).resolves.toMatchObject({kind: 'written'});

    expect(harness.device.posts.filter((post) => post.paths.includes('ip.hotspot.host'))).toHaveLength(1);

    firstController.abort();
    firstLifetime.end();
  });
});

describe('policy facade signal cleanup', () => {
  it('removes signal listeners after refresh, apply, and save settle', async () => {
    const harness = setup();

    setPolicyReplies(harness);
    harness.device.set(SAVE, WRITE_OK);

    const service = createPoliciesService({rci: harness.rci, interfaces: harness.service});
    const lifetime = createPluginLifetime();
    const contextController = new AbortController();
    const optionController = new AbortController();
    const facade = createPoliciesFacade(service, lifetime, contextController.signal);
    const contextListenerCount = getEventListeners(contextController.signal, 'abort').length;
    const optionListenerCount = getEventListeners(optionController.signal, 'abort').length;
    const calls = [
      ...Array.from({length: 3}, () => facade.refresh({signal: contextController.signal})),
      ...Array.from({length: 3}, () => facade.apply([], {signal: contextController.signal})),
      ...Array.from({length: 3}, () => facade.save({signal: contextController.signal})),
      ...Array.from({length: 3}, () => facade.refresh({signal: optionController.signal})),
      ...Array.from({length: 3}, () => facade.apply([], {signal: optionController.signal})),
      ...Array.from({length: 3}, () => facade.save({signal: optionController.signal})),
    ];

    await settle();
    await Promise.all(calls);

    expect(getEventListeners(contextController.signal, 'abort')).toHaveLength(contextListenerCount);
    expect(getEventListeners(optionController.signal, 'abort')).toHaveLength(optionListenerCount);

    const alreadyAborted = new AbortController();

    alreadyAborted.abort();
    await expect(facade.refresh({signal: alreadyAborted.signal})).rejects.toMatchObject({name: 'AbortError'});
    expect(getEventListeners(contextController.signal, 'abort')).toHaveLength(contextListenerCount);

    contextController.abort();
    lifetime.end();
  });
});
