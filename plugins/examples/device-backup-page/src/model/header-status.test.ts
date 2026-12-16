import {describe, expect, it} from 'vitest';
import {golden} from '../test-support/wire';
import type {CopiesAnswer, Status} from './api';
import {type HeaderInput, headerStatus} from './header-status';
import {decodeStatus} from './decode';

const status = (change?: (body: Record<string, any>) => void): Status => {
  const body = structuredClone(golden<{body: Record<string, any>}>('status-ok').body);

  change?.(body);

  return decodeStatus(body);
};

const cloudStatus = (name: string, change?: (body: Record<string, any>) => void): Status => {
  const body = structuredClone(golden<{body: Record<string, any>}>(name).body);

  change?.(body);

  return decodeStatus(body);
};

const copies = (change?: Partial<CopiesAnswer>): CopiesAnswer => ({
  diskPresent: true,
  copies: [],
  freeBytes: 100,
  neededBytes: 50,
  ...change,
});

const input = (change: Partial<HeaderInput>): HeaderInput => ({
  down: null,
  status: status(),
  password: 'set',
  copies: copies(),
  ...change,
});

describe('the state the header names', () => {
  it.each(
    [
      ['a schedule that is on', {}, {state: 'on', reason: null}],
      ['a schedule that is off', {status: status((body) => {
        body.settings.enabled = false;
      })}, {state: 'off', reason: null}],
      ['no answer yet', {status: null}, null],
      ['a backend that is starting', {down: 'starting', status: null}, null],
      ['a backend that is blocked', {down: 'blocked', status: null}, {state: 'error', reason: 'backend'}],
      ['a backend that does not answer', {down: 'unavailable', status: null}, {state: 'error', reason: 'backend'}],
      ['a plugin that is disabled', {down: 'disabled', status: null}, {state: 'error', reason: 'backend'}],
      ['a plugin that is not approved', {down: 'not-approved', status: null}, {state: 'error', reason: 'backend'}],
      ['a firmware without a full backup', {password: 'unsupported'}, {state: 'error', reason: 'unsupported'}],
      ['no security key', {password: 'not-set'}, {state: 'error', reason: 'no-key'}],
      ['a key the router could not be asked about', {password: 'unknown'}, {state: 'on', reason: null}],
      ['a disk that is away', {copies: copies({diskPresent: false, freeBytes: null, neededBytes: null})}, {
        state: 'error',
        reason: 'disk-away',
      }],
      ['a disk that is away with the schedule off', {
        status: status((body) => {
          body.settings.enabled = false;
        }),
        copies: copies({diskPresent: false, freeBytes: null, neededBytes: null}),
      }, {state: 'error', reason: 'disk-away'}],
      ['no disk chosen, so nothing to be away', {
        status: status((body) => {
          body.settings.disk = '';
          body.settings.enabled = false;
        }),
        copies: copies({diskPresent: false, freeBytes: null, neededBytes: null}),
      }, {state: 'off', reason: null}],
      ['a disk with exactly what a run needs', {copies: copies({freeBytes: 50, neededBytes: 50})}, {
        state: 'on',
        reason: null,
      }],
      ['a disk with one byte too little', {copies: copies({freeBytes: 49, neededBytes: 50})}, {
        state: 'error',
        reason: 'no-space',
      }],
      ['a full disk', {copies: copies({freeBytes: 0, neededBytes: 50})}, {state: 'error', reason: 'no-space'}],
      ['a list that is not read yet', {copies: null}, {state: 'on', reason: null}],
      ['a send to the cloud that failed with no retry waiting', {status: cloudStatus('status-cloud-failed')}, {
        state: 'warning',
        reason: 'cloud-failed',
      }],
      ['a send to the cloud that failed with a retry waiting', {status: cloudStatus('status-cloud-retry')}, {
        state: 'on',
        reason: null,
      }],
      ['a failed send while the cloud is switched off', {
        status: cloudStatus('status-cloud-failed', (body) => {
          body.cloud.settings.enabled = false;
        }),
      }, {state: 'on', reason: null}],
      ['a failed send while another one is going', {
        status: cloudStatus('status-cloud-failed', (body) => {
          body.cloud.upload = {name: body.cloud.last.name, bytes: 1, size: 2};
        }),
      }, {state: 'on', reason: null}],
      ['a failed send and a disk that is away: the error wins', {
        status: cloudStatus('status-cloud-failed'),
        copies: copies({diskPresent: false, freeBytes: null, neededBytes: null}),
      }, {state: 'error', reason: 'disk-away'}],
    ] as const,
  )('%s', (_name, change, expected) => {
    expect(headerStatus(input(change as Partial<HeaderInput>))).toEqual(expected);
  });

  it('names a failed last run, but not a copy the router left unconfirmed', () => {
    const failed = golden<{body: Record<string, any>}>('status-failed').body;

    expect(headerStatus(input({status: decodeStatus(failed)}))).toEqual({state: 'error', reason: 'last-failed'});

    const unconfirmed = structuredClone(failed);

    unconfirmed.last.unconfirmed = true;

    expect(headerStatus(input({status: decodeStatus(unconfirmed)}))).toEqual({state: 'on', reason: null});
  });

  it('names the first problem to fix when there are several', () => {
    const failed = decodeStatus(golden<{body: Record<string, any>}>('status-failed').body);

    expect(headerStatus(input({
      status: failed,
      password: 'not-set',
      copies: copies({diskPresent: false, freeBytes: null, neededBytes: null}),
    }))).toEqual({state: 'error', reason: 'no-key'});
    expect(headerStatus(input({
      status: failed,
      copies: copies({freeBytes: 1, neededBytes: 50}),
    }))).toEqual({state: 'error', reason: 'no-space'});
    // A disk that is away comes before a failed last run, and the failed run shows once the disk is back.
    expect(headerStatus(input({
      status: failed,
      copies: copies({diskPresent: false, freeBytes: null, neededBytes: null}),
    }))).toEqual({state: 'error', reason: 'disk-away'});
    expect(headerStatus(input({status: failed}))).toEqual({state: 'error', reason: 'last-failed'});
  });
});
