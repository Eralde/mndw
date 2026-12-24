import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PolicySnapshot} from '@mndw/sdk';
import {createPluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {type Harness, disposers, settle, setup} from '../../interfaces/interfaces-test-harness.js';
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

    harness.device.set(POLICY_PATH, {
      Policy0: {
        ...POLICY_REPLY.Policy0,
        description: 'Test A2',
      },
    });

    const latest = service.refresh();

    await settle();
    await latest;

    expect(completed).toBe(true);
    expect(facade.snapshot).toBe(first);
    await expect(facade.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.apply([{kind: 'delete', id: 'Policy0'}])).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.save()).rejects.toMatchObject({name: 'AbortError'});
  });
});
