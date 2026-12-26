import type {RciQuery} from '@rci-tools/core';
import {type InterfaceApplyOptions, type InterfaceApplyResult, InterfaceWriteError} from '@mndw/sdk';
import {firstValueFrom} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  BATCH_MS,
  ERROR_STATUS,
  type Harness,
  LAST_CHANGE,
  POLL_MS,
  SAVE,
  SC,
  START,
  WRITE_OK,
  disposers,
  read,
  settle,
  setup,
} from './interfaces-test-harness.js';
import {InterfaceReadError} from './interfaces.service.js';

const INTERFACE = 'interface';
const ROUTE = 'ip.route';

const WRITE_INTERFACE: RciQuery = {path: INTERFACE, data: {name: 'Bridge0', description: 'new'}};
const WRITE_ROUTE: RciQuery = {path: ROUTE, data: {network: '10.0.0.0'}};
const SAVE_QUERY: RciQuery = {path: SAVE};

const NEW_SC = {Bridge0: {description: 'new'}};

// The device after a write: the saved configuration has the new value, and the last change has a new date.
async function ready(): Promise<Harness> {
  const harness = setup();
  const {device} = harness;

  device.set(INTERFACE, WRITE_OK);
  device.set(ROUTE, WRITE_OK);
  device.onPost(
    INTERFACE,
    () => {
      device.set(SC, NEW_SC);
      device.set(LAST_CHANGE, {date: 'd2', checksum: 'c1'});
    },
  );

  await read(harness.service);

  return harness;
}

// The outcome is observed before the clock runs, so a rejection never goes unhandled in between.
function watch<T>(promise: Promise<T>): Promise<{value: T} | {error: unknown}> {
  return promise.then(
    (value) => ({value}),
    (error: unknown) => ({error}),
  );
}

async function unwrap<T>(outcome: Promise<{value: T} | {error: unknown}>): Promise<T> {
  const result = await outcome;

  if ('error' in result) {
    throw result.error;
  }

  return result.value;
}

async function applied(
  harness: Harness,
  queries: readonly RciQuery[],
  options?: InterfaceApplyOptions,
): Promise<InterfaceApplyResult> {
  const outcome = watch(harness.service.apply(queries, options));

  await settle();

  return unwrap(outcome);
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

describe('apply without a write', () => {
  it.each([
    {name: 'no queries', queries: [] as RciQuery[]},
    {name: 'only a save', queries: [SAVE_QUERY]},
  ])('resolves unchanged with the current set and sends nothing: $name', async ({queries}) => {
    const harness = setup();

    expect(await harness.service.apply(queries)).toEqual({kind: 'unchanged', replies: null});

    const first = await read(harness.service);

    expect(await harness.service.apply(queries)).toEqual({kind: 'unchanged', replies: first});
    expect(harness.device.posts).toHaveLength(1);
  });
});

describe('the write request', () => {
  it.each([
    {name: 'a save first', queries: [SAVE_QUERY, WRITE_INTERFACE, WRITE_ROUTE]},
    {name: 'a save in the middle', queries: [WRITE_INTERFACE, SAVE_QUERY, WRITE_ROUTE]},
    {name: 'two saves', queries: [SAVE_QUERY, WRITE_INTERFACE, WRITE_ROUTE, SAVE_QUERY]},
  ])('carries the writes in order and one save, last: $name', async ({queries}) => {
    const harness = await ready();

    await applied(harness, queries);

    expect(harness.device.posts[1]?.paths).toEqual([INTERFACE, ROUTE, SAVE]);
  });
});

describe('the outcome of apply', () => {
  it('resolves written with the replies read after the save', async () => {
    const harness = await ready();
    const result = await applied(harness, [WRITE_INTERFACE]);

    expect(result.kind).toBe('written');
    expect(result.replies?.sc).toEqual(NEW_SC);
    expect(result.replies).toBe(harness.service.replies);
    expect(harness.device.posts).toHaveLength(3);
    expect(harness.device.posts[2]?.paths).toContain(SC);
  });

  it('resolves written-not-reread when only the read afterwards fails, and the next read ignores maxAgeMs', async () => {
    const harness = await ready();
    const before = harness.service.replies;

    harness.device.onPost(INTERFACE, () => harness.device.set(SC, ERROR_STATUS));

    const result = await applied(harness, [WRITE_INTERFACE]);

    expect(result).toMatchObject({kind: 'written-not-reread', replies: before});
    expect((result as {error: unknown}).error).toBeInstanceOf(InterfaceReadError);

    harness.device.set(SC, NEW_SC);

    const reads = harness.device.postsWith(SC);

    await read(harness.service, {maxAgeMs: 60_000});

    expect(harness.device.postsWith(SC)).toBe(reads + 1);
  });

  it('rejects with the transport error when the write request fails, and the next read ignores maxAgeMs', async () => {
    const harness = await ready();
    const failure = new Error('router unreachable');

    harness.device.failNext(failure);

    const outcome = watch(harness.service.apply([WRITE_INTERFACE]));

    await settle();

    await expect(unwrap(outcome)).rejects.toBe(failure);
    expect(harness.device.posts).toHaveLength(2);

    await read(harness.service, {maxAgeMs: 60_000});

    expect(harness.device.postsWith(SC)).toBe(2);
  });
});

describe('a device that refuses a write', () => {
  it('rejects with the failed query when the device refuses one write, after reading again', async () => {
    const harness = await ready();

    harness.device.set(ROUTE, ERROR_STATUS);

    const caught = harness.service.apply([WRITE_INTERFACE, WRITE_ROUTE]).catch((error: unknown) => error);

    await settle();

    const error = (await caught) as InterfaceWriteError;

    expect(error).toBeInstanceOf(InterfaceWriteError);
    expect(error.errors).toHaveLength(1);
    expect(error.errors[0]?.query).toBe(WRITE_ROUTE);
    expect(Object.keys(error.errors[0]?.errors ?? {})).not.toHaveLength(0);
    expect(error.replies).toBe(harness.service.replies);
    expect(error.replies?.sc).toEqual(NEW_SC);
  });

  it('rejects with an InterfaceWriteError that names the save when only the save fails, and still reads again', async () => {
    const harness = await ready();
    const subscription = harness.listen();

    harness.device.set(SAVE, ERROR_STATUS);

    const caught = harness.service.apply([WRITE_INTERFACE]).catch((error: unknown) => error);

    await settle();

    const error = (await caught) as InterfaceWriteError;

    expect(error).toBeInstanceOf(InterfaceWriteError);
    expect(error.errors.map((entry) => entry.query)).toEqual([SAVE_QUERY]);
    expect(harness.device.postsWith(SC)).toBe(2);
    expect(harness.emitted).toHaveLength(2);
    expect(harness.emitted[1]?.sc).toEqual(NEW_SC);

    subscription.unsubscribe();
  });
});

describe('apply and the other reads', () => {
  it('is not sent again when a priority task preempts the queue meanwhile', async () => {
    const harness = await ready();
    const release = harness.device.holdNext();
    const outcome = watch(harness.service.apply([WRITE_INTERFACE]));

    await settle();

    const priority = firstValueFrom(harness.rci.queue({path: 'show.system'}, {isPriorityTask: true}));

    await settle();
    release();
    await settle();
    await priority;
    await unwrap(outcome);

    expect(harness.device.postsWith(INTERFACE)).toBe(1);
  });

  it('is not answered by a read that started before the write, and a refresh during its re-read joins it', async () => {
    const harness = setup();
    const {device, service} = harness;

    device.set(INTERFACE, WRITE_OK);
    device.onPost(INTERFACE, () => device.set(SC, NEW_SC));

    // The first read is on its way with the old values when the write starts.
    const releaseOld = device.holdNext({snapshot: true});
    const older = watch(service.refresh());

    await settle();

    const applying = watch(service.apply([WRITE_INTERFACE]));

    await settle();

    const releaseReread = device.holdNext();

    releaseOld();
    await settle();

    const joined = watch(service.refresh());

    await settle();
    expect(device.posts).toHaveLength(3);
    releaseReread();
    await settle();

    const olderReplies = await unwrap(older);
    const result = await unwrap(applying);

    expect(olderReplies.sc).toEqual({Bridge0: {description: 'home'}});
    expect(result).toMatchObject({kind: 'written'});
    expect((result as {replies: {sc: unknown}}).replies.sc).toEqual(NEW_SC);
    expect(await unwrap(joined)).toBe(service.replies);
    expect(device.posts).toHaveLength(3);
  });
});

describe('apply and the poller', () => {
  it('leaves the cache key of the re-read, so a later checksum move reads once and emits nothing', async () => {
    const harness = await ready();
    const {device, service} = harness;

    harness.listen();

    const result = await applied(harness, [WRITE_INTERFACE]);

    expect(device.postsWith(SC)).toBe(2);

    // The device finishes saving in the background: the checksum moves, the content stays.
    device.set(LAST_CHANGE, {date: 'd2', checksum: 'c2'});
    await settle(POLL_MS * 2 + BATCH_MS * 4);

    expect(device.postsWith(SC)).toBe(3);
    expect(harness.emitted).toHaveLength(2);
    expect(service.replies).toBe(result.replies);
  });
});

describe('a caller that stops waiting for apply', () => {
  it('rejects with an AbortError, while the write request, the re-read and the emission go on', async () => {
    const harness = await ready();
    const controller = new AbortController();
    const subscription = harness.listen();
    const release = harness.device.holdNext();
    const applying = harness.service.apply([WRITE_INTERFACE], {signal: controller.signal});
    const rejection = expect(applying).rejects.toMatchObject({name: 'AbortError'});

    await settle();
    controller.abort();
    await rejection;

    expect(harness.device.posts[1]?.aborted).toBe(false);

    release();
    await settle();

    expect(harness.device.posts[1]?.aborted).toBe(false);
    expect(harness.device.postsWith(SC)).toBe(2);
    expect(harness.emitted).toHaveLength(2);
    expect(harness.service.replies?.sc).toEqual(NEW_SC);

    subscription.unsubscribe();
  });
});
