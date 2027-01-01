import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {RciQuery} from '@rci-tools/core';
import type {InterfaceReplies} from '@mndw/sdk';
import {Subject} from 'rxjs';
import {createPluginLifetime} from '../../runtime/plugin-lifetime.js';
import {createInterfacesFacade} from './interfaces-facade.js';
import type {InterfacesService} from './interfaces.service.js';
import {
  type FakeDevice,
  type Harness,
  LAST_CHANGE,
  POLL_MS,
  SC,
  START,
  WRITE_OK,
  disposers,
  read,
  settle,
  setup,
} from './interfaces-test-harness.js';

const WRITE: RciQuery = {path: 'interface', data: {name: 'Bridge0', description: 'new'}};

const pollsOf = (device: FakeDevice): number => {
  return device.posts.filter((post) => post.paths.length === 1 && post.paths[0] === LAST_CHANGE).length;
};

// One plugin context: the facade and the two things a context's disposal ends.
function contextOf(harness: Harness) {
  const lifetime = createPluginLifetime();
  const controller = new AbortController();
  const facade = createInterfacesFacade(harness.service, lifetime, controller.signal);

  return {
    facade,
    end: (): void => {
      controller.abort();
      lifetime.end();
    },
  };
}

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

describe('the interfaces facade of a plugin context', () => {
  it('is frozen, has a null prototype and passes the shared replies on', async () => {
    const harness = setup();
    const {facade} = contextOf(harness);

    expect(Object.isFrozen(facade)).toBe(true);
    expect(Object.getPrototypeOf(facade)).toBeNull();
    expect(Object.keys(facade).sort()).toEqual(['apply', 'refresh', 'replies', 'replies$']);
    expect(facade.replies).toBeNull();

    const refreshing = facade.refresh();

    await settle();

    const replies = await refreshing;

    expect(facade.replies).toBe(replies);
    expect(harness.service.replies).toBe(replies);
  });

  it('completes replies$ at the end, keeps the last replies and rejects later calls with an AbortError', async () => {
    const harness = setup();
    const {facade, end} = contextOf(harness);
    const seen: InterfaceReplies[] = [];

    let completed = false;

    facade.replies$.subscribe({next: (value) => seen.push(value), complete: () => (completed = true)});

    const first = await read(harness.service);

    end();

    expect(completed).toBe(true);
    expect(seen).toEqual([first]);

    // The host goes on: the context no longer follows it.
    harness.device.set(SC, {Bridge0: {description: 'later'}});

    const later = await read(harness.service);

    expect(later).not.toBe(first);
    expect(facade.replies).toBe(first);
    await expect(facade.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.apply([WRITE])).rejects.toMatchObject({name: 'AbortError'});

    let lateCompleted = false;
    const lateNext = vi.fn();

    facade.replies$.subscribe({next: lateNext, complete: () => (lateCompleted = true)});

    expect(lateCompleted).toBe(true);
    expect(lateNext).not.toHaveBeenCalled();
  });

  it('lets an apply that is running at the end settle with its result', async () => {
    const harness = setup();
    const {facade, end} = contextOf(harness);

    harness.device.set('interface', WRITE_OK);
    await read(harness.service);

    const release = harness.device.holdNext();
    const applying = facade.apply([WRITE]);

    await settle();
    end();
    release();
    await settle();

    expect((await applying).kind).toBe('written');
  });
});

describe('interface facade options', () => {
  it('passes interface options directly without joining the plugin signal', async () => {
    const replies = {show: {}, sc: {}, configChecksum: null, readAt: 1} as InterfaceReplies;
    const refresh = vi.fn(() => Promise.resolve(replies));
    const apply = vi.fn(() => Promise.resolve({kind: 'unchanged'}));
    const service = {
      replies: null,
      replies$: new Subject<InterfaceReplies>().asObservable(),
      refresh,
      apply,
    } as unknown as InterfacesService;
    const facade = createInterfacesFacade(service, createPluginLifetime(), new AbortController().signal);
    const refreshOptions = {maxAgeMs: 123, signal: new AbortController().signal};
    const applyOptions = {signal: new AbortController().signal};

    await facade.refresh(refreshOptions);
    await facade.apply([WRITE], applyOptions);

    expect(refresh).toHaveBeenCalledWith(refreshOptions);
    expect(apply).toHaveBeenCalledWith([WRITE], applyOptions);
  });
});

describe('the poller across plugin contexts', () => {
  it('runs while any context subscribes, and stops when the last one unsubscribes or ends', async () => {
    const harness = setup();
    const first = contextOf(harness);
    const second = contextOf(harness);

    await read(harness.service);

    const subscription = first.facade.replies$.subscribe();

    second.facade.replies$.subscribe();
    await settle(POLL_MS * 2 + 1);

    const polls = pollsOf(harness.device);

    expect(polls).toBeGreaterThan(0);

    // One context is still subscribed.
    subscription.unsubscribe();
    await settle(POLL_MS * 3);

    expect(pollsOf(harness.device)).toBeGreaterThan(polls);

    // The last one ends with its context.
    second.end();

    const stopped = pollsOf(harness.device);

    first.end();
    first.facade.replies$.subscribe();
    await settle(POLL_MS * 5);

    expect(pollsOf(harness.device)).toBe(stopped);

    await read(harness.service, {maxAgeMs: 60_000});

    expect(harness.device.postsWith(SC)).toBe(2);
  });
});
