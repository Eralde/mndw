// @vitest-environment happy-dom
import {NEVER, Observable, Subject, of, throwError} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const transportAuthErrors = await vi.hoisted(async () => {
  const {Subject: HoistedSubject} = await import('rxjs');

  return new HoistedSubject<void>();
});

// The real transport raises auth errors from an XHR 401; the test raises them by hand.
vi.mock('@rci-tools/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@rci-tools/core')>();

  class TestTransport extends actual.XHRTransport {
    public override readonly authError$ = transportAuthErrors.asObservable();
  }

  return {...actual, XHRTransport: TestTransport};
});

import {RCI_HEARTBEAT_INTERVAL_MS, RciService} from './rci.service.js';

const services: RciService[] = [];

function createService(): RciService {
  const service = new RciService();

  vi.spyOn(service.auth, 'logout').mockReturnValue(of({}));
  services.push(service);

  return service;
}

function mockQueue(service: RciService, response: Observable<unknown> = of({})) {
  const queue = vi.spyOn(service.driver, 'queue');

  queue.mockReturnValue(response as never);

  return queue;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const service of services) {
    service.logout().subscribe();
  }

  services.length = 0;

  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RciService heartbeat', () => {
  it('sends show.system immediately and periodically after an authenticated check', async () => {
    const service = createService();
    const queue = mockQueue(service);

    vi.spyOn(service.auth, 'isAuthenticated').mockReturnValue(of(true));

    service.isAuthenticated().subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS);

    expect(queue).toHaveBeenNthCalledWith(1, {path: 'show.system'});
    expect(queue).toHaveBeenNthCalledWith(2, {path: 'show.system'});
  });

  it('starts heartbeat after a successful login', async () => {
    const service = createService();
    const queue = mockQueue(service);

    vi.spyOn(service.auth, 'login').mockReturnValue(of(true));

    service.login('user', 'password').subscribe();
    await vi.advanceTimersByTimeAsync(0);

    expect(queue).toHaveBeenCalledWith({path: 'show.system'});
  });

  it('continues polling after a failed heartbeat request', async () => {
    const service = createService();
    const queue = mockQueue(service);

    queue
      .mockReturnValueOnce(throwError(() => new Error('temporary failure')))
      .mockReturnValue(of({}));

    vi.spyOn(service.auth, 'isAuthenticated').mockReturnValue(of(true));

    service.isAuthenticated().subscribe();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS);

    expect(queue).toHaveBeenCalledTimes(2);
  });

  it('does not overlap heartbeat requests', async () => {
    const service = createService();
    const pending = new Subject<unknown>();
    const queue = mockQueue(service, pending);

    vi.spyOn(service.auth, 'isAuthenticated').mockReturnValue(of(true));

    service.isAuthenticated().subscribe();
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS * 2);

    expect(queue).toHaveBeenCalledTimes(1);

    pending.complete();
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS);

    expect(queue).toHaveBeenCalledTimes(2);
  });
});

describe('RciService detailed login', () => {
  it('starts heartbeat after a successful detailed login', async () => {
    const service = createService();
    const queue = mockQueue(service);

    vi.spyOn(service.auth, 'loginDetailed').mockReturnValue(of({success: true, protocol: null}));

    service.loginDetailed('user', 'password').subscribe();
    await vi.advanceTimersByTimeAsync(0);

    expect(queue).toHaveBeenCalledWith({path: 'show.system'});
  });

  it.each(['rejected', 'unavailable'] as const)('keeps heartbeat stopped after a %s detailed login', async (reason) => {
    const service = createService();
    const queue = mockQueue(service);
    const results: unknown[] = [];

    vi.spyOn(service.auth, 'loginDetailed').mockReturnValue(of({success: false, reason, protocol: null}));

    service.loginDetailed('user', 'password').subscribe((details) => results.push(details));
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS);

    expect(results).toEqual([{success: false, reason, protocol: null}]);
    expect(queue).not.toHaveBeenCalled();
  });
});

describe('RciService authentication lifecycle', () => {
  it('stops heartbeat when logging out', async () => {
    const service = createService();
    const queue = mockQueue(service);

    vi.spyOn(service.auth, 'isAuthenticated').mockReturnValue(of(true));

    service.isAuthenticated().subscribe();
    await vi.advanceTimersByTimeAsync(0);
    service.logout().subscribe();
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS * 2);

    expect(queue).toHaveBeenCalledTimes(1);
  });

  it('does not start heartbeat when authentication check is false', async () => {
    const service = createService();
    const queue = mockQueue(service, NEVER);

    vi.spyOn(service.auth, 'isAuthenticated').mockReturnValue(of(false));

    service.isAuthenticated().subscribe();
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS);

    expect(queue).not.toHaveBeenCalled();
  });
});

describe('RciService auth errors', () => {
  it('exposes one stable authError$ observable', () => {
    const service = createService();

    expect(service.authError$).toBe(service.authError$);
  });

  it('stops heartbeat on an auth error even when nobody subscribes to authError$', async () => {
    const service = createService();
    const queue = mockQueue(service);

    vi.spyOn(service.auth, 'isAuthenticated').mockReturnValue(of(true));

    service.isAuthenticated().subscribe();
    await vi.advanceTimersByTimeAsync(0);
    transportAuthErrors.next();
    await vi.advanceTimersByTimeAsync(RCI_HEARTBEAT_INTERVAL_MS * 2);

    expect(queue).toHaveBeenCalledTimes(1);
  });

  it('forwards auth errors to subscribers', () => {
    const service = createService();
    const received = vi.fn();

    service.authError$.subscribe(received);
    transportAuthErrors.next();

    expect(received).toHaveBeenCalledTimes(1);
  });
});
