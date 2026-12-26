// @vitest-environment happy-dom

import {Subject} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {createSessionExpiry, sessionLost$} from './session-expiry.js';

function setup(authenticated = true) {
  let generation = 1;
  let isAuthenticated = authenticated;
  let isAuthInitInFlight = false;
  const expiry = createSessionExpiry({
    getAuthRunGeneration: () => generation,
    isAuthenticated: () => isAuthenticated,
    isAuthInitInFlight: () => isAuthInitInFlight,
  });
  const expired = vi.fn();

  expiry.expired$.subscribe(expired);

  return {
    expiry,
    expired,
    nextRun: (): void => {
      generation += 1;
    },
    setAuthenticated: (value: boolean): void => {
      isAuthenticated = value;
    },
    setInitInFlight: (value: boolean): void => {
      isAuthInitInFlight = value;
    },
  };
}

describe('createSessionExpiry', () => {
  it('emits when a guarded request reports a 401', () => {
    const {expiry, expired} = setup();

    expiry.guard()();

    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('emits once for several 401s of the same auth run', () => {
    const {expiry, expired} = setup();
    const first = expiry.guard();
    const second = expiry.guard();

    first();
    second();
    first();

    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('ignores a 401 for a request started before the current auth run', () => {
    const {expiry, expired, nextRun} = setup();
    const report = expiry.guard();

    nextRun();
    report();

    expect(expired).not.toHaveBeenCalled();
  });

  it('ignores a 401 while not authenticated', () => {
    const {expiry, expired} = setup(false);

    expiry.guard()();

    expect(expired).not.toHaveBeenCalled();
  });

  it('ignores a 401 while the authenticated init is in flight, then reports once it is done', () => {
    const {expiry, expired, setInitInFlight} = setup();

    setInitInFlight(true);
    expiry.guard()();
    expect(expired).not.toHaveBeenCalled();

    setInitInFlight(false);
    expiry.guard()();
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('emits again for a later auth run', () => {
    const {expiry, expired, nextRun} = setup();

    expiry.guard()();
    nextRun();
    expiry.guard()();

    expect(expired).toHaveBeenCalledTimes(2);
  });
});

describe('sessionLost$', () => {
  it('merges RCI auth errors and daemon 401s, and stops the heartbeat on a daemon 401', () => {
    const authError$ = new Subject<void>();
    const expired$ = new Subject<void>();
    const stopHeartbeat = vi.fn();
    const lost = vi.fn();

    sessionLost$({authError$, stopHeartbeat}, {expired$}, () => true).subscribe(lost);

    authError$.next();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(stopHeartbeat).not.toHaveBeenCalled();

    expired$.next();
    expect(lost).toHaveBeenCalledTimes(2);
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
  });

  it('ignores both sources while not authenticated', () => {
    const authError$ = new Subject<void>();
    const expired$ = new Subject<void>();
    const lost = vi.fn();
    let authenticated = true;

    sessionLost$({authError$, stopHeartbeat: vi.fn()}, {expired$}, () => authenticated).subscribe(lost);

    expired$.next();

    authenticated = false;

    authError$.next();
    expired$.next();

    expect(lost).toHaveBeenCalledTimes(1);
  });
});
