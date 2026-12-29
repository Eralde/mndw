import type {RciManager, RciQuery} from '@rci-tools/core';
import {expect, it, vi} from 'vitest';
import {type Observable, of, throwError} from 'rxjs';
import probeCapture from './fixtures/probe-show-device-list.json';
import {ClientsCommand, DEVICE_LIST_PROBE_QUERY, DEVICE_LIST_QUERY, HOTSPOT_QUERY} from './clients-command.js';

const probeReply = probeCapture[0]?.probe;

function fakeRci(
  answer: (queries: readonly RciQuery[]) => Observable<unknown>,
): {readonly rci: Pick<RciManager, 'queue'>; readonly queue: ReturnType<typeof vi.fn>} {
  const queue = vi.fn((queries: readonly RciQuery[]) => answer(queries));

  return {rci: {queue} as unknown as Pick<RciManager, 'queue'>, queue};
}

it('uses show device-list when the probe finds and permits it, and probes once', async () => {
  const {rci, queue} = fakeRci(() => of([probeReply]));
  const command = new ClientsCommand(rci);

  await expect(command.select()).resolves.toEqual({source: 'device-list', query: DEVICE_LIST_QUERY});
  await expect(command.select()).resolves.toEqual({source: 'device-list', query: DEVICE_LIST_QUERY});

  expect(queue).toHaveBeenCalledTimes(1);
  expect(queue).toHaveBeenCalledWith([DEVICE_LIST_PROBE_QUERY]);
});

it.each([
  {label: 'command absent', reply: {found: false, permitted: true}},
  {label: 'command denied', reply: {found: true, permitted: false}},
])('uses show ip hotspot when probe says $label', async ({reply}) => {
  const {rci, queue} = fakeRci(() => of([reply]));
  const command = new ClientsCommand(rci);

  await expect(command.select()).resolves.toEqual({source: 'hotspot', query: HOTSPOT_QUERY});
  await expect(command.select()).resolves.toEqual({source: 'hotspot', query: HOTSPOT_QUERY});

  expect(queue).toHaveBeenCalledTimes(1);
});

it('retries a failed probe on the next read', async () => {
  let failProbe = true;
  const {rci, queue} = fakeRci((queries) => {
    if (queries[0]?.path === DEVICE_LIST_PROBE_QUERY.path && failProbe) {
      return throwError(() => new Error('probe failed'));
    }

    return of([queries[0]?.path === DEVICE_LIST_PROBE_QUERY.path ? probeReply : {host: []}]);
  });
  const command = new ClientsCommand(rci);

  await expect(command.request()).resolves.toMatchObject({source: 'hotspot', reply: {host: []}});

  failProbe = false;

  await expect(command.request()).resolves.toMatchObject({source: 'device-list', reply: {host: []}});

  expect(queue).toHaveBeenCalledTimes(4);
});

it.each([
  {label: 'missing', reply: undefined},
  {label: 'not an object', reply: 'invalid probe reply'},
])('retries a $label probe reply on the next read', async ({reply}) => {
  let firstProbe = true;
  const {rci, queue} = fakeRci((queries) => {
    if (queries[0]?.path === DEVICE_LIST_PROBE_QUERY.path) {
      if (firstProbe) {
        firstProbe = false;

        return of([reply]);
      }

      return of([probeReply]);
    }

    return of([{host: []}]);
  });
  const command = new ClientsCommand(rci);

  await expect(command.request()).resolves.toMatchObject({source: 'hotspot', reply: {host: []}});
  await expect(command.request()).resolves.toMatchObject({source: 'device-list', reply: {host: []}});

  expect(queue).toHaveBeenCalledTimes(4);
});

it('sends each command as an RCI batch', async () => {
  const {rci, queue} = fakeRci((queries) => {
    return of([queries[0]?.path === DEVICE_LIST_PROBE_QUERY.path ? probeReply : {host: []}]);
  });
  const command = new ClientsCommand(rci);

  await expect(command.request()).resolves.toMatchObject({source: 'device-list', reply: {host: []}});

  expect(queue.mock.calls).toEqual([
    [[DEVICE_LIST_PROBE_QUERY]],
    [[DEVICE_LIST_QUERY]],
  ]);
});
