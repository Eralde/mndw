// @vitest-environment happy-dom
import {EMPTY} from 'rxjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createLeaveGuardService} from './leave-guard.service.js';

type Decision = 'leave' | 'stay' | 'empty' | 'error' | 'none' | 'own' | 'removed';

const cases: Array<{
  name: string;
  decision: Decision;
  confirmed?: boolean;
  expected: 'pass' | 'held';
  proceeds: boolean;
}> = [
  {
    name: 'passes when no guard applies',
    decision: 'none',
    expected: 'pass',
    proceeds: false,
  },
  {
    name: 'passes when target is the guard owner',
    decision: 'own',
    expected: 'pass',
    proceeds: false,
  },
  {
    name: 'ignores a guard whose page route is gone',
    decision: 'removed',
    expected: 'pass',
    proceeds: false,
  },
  {
    name: 'proceeds after a leave answer',
    decision: 'leave',
    expected: 'held',
    proceeds: true,
  },
  {
    name: 'holds after a stay answer',
    decision: 'stay',
    expected: 'held',
    proceeds: false,
  },
  {
    name: 'holds when the guard completes without an answer',
    decision: 'empty',
    expected: 'held',
    proceeds: false,
  },
  {
    name: 'asks the host after an error and proceeds when confirmed',
    decision: 'error',
    confirmed: true,
    expected: 'held',
    proceeds: true,
  },
  {
    name: 'asks the host after an error and stays when declined',
    decision: 'error',
    confirmed: false,
    expected: 'held',
    proceeds: false,
  },
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('LeaveGuardService request', () => {
  it.each(cases)('$name', async ({decision, confirmed, expected, proceeds}) => {
    const error = new Error('guard failed');
    const routes = new Set(['draft-page']);
    const confirmOnError = vi.fn(() => Promise.resolve(confirmed ?? false));
    const logError = vi.fn();
    const service = createLeaveGuardService({
      hasRoute: (owner) => routes.has(owner),
      confirmOnError,
      logError,
    });
    const canLeave = vi.fn(() => {
      switch (decision) {
        case 'leave':
          return true;
        case 'stay':
          return false;
        case 'empty':
          return EMPTY;
        case 'error':
          return Promise.reject(error);
        default:
          return true;
      }
    });
    const scope = Symbol('page');
    const proceed = vi.fn();

    if (decision !== 'none') {
      service.register('draft-page', scope, {canLeave});
    }

    if (decision === 'removed') {
      routes.delete('draft-page');
    }

    const result = service.request({key: 'push:/settings', plugin: decision === 'own' ? 'draft-page' : null}, proceed);

    expect(result).toBe(expected);

    if (decision === 'error') {
      await vi.waitFor(() => expect(confirmOnError).toHaveBeenCalledTimes(1));
    } else if (expected === 'held' && proceeds) {
      await vi.waitFor(() => {
        expect(proceed).toHaveBeenCalledTimes(1);
      });
    }

    expect(canLeave).toHaveBeenCalledTimes(expected === 'pass' ? 0 : 1);
    expect(confirmOnError).toHaveBeenCalledTimes(decision === 'error' ? 1 : 0);
    expect(logError).toHaveBeenCalledTimes(decision === 'error' ? 1 : 0);

    if (decision === 'error') {
      expect(logError).toHaveBeenCalledWith(error);
    }
  });

  it('keeps one pending check for repeated requests with the same key', () => {
    let answer: ((value: boolean) => void) | undefined;
    const canLeave = vi.fn(() =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const proceed = vi.fn();

    service.register('draft-page', Symbol('page'), {canLeave});

    expect(service.request({key: 'push:/settings', plugin: null}, proceed)).toBe('held');
    expect(service.request({key: 'push:/settings', plugin: null}, vi.fn())).toBe('held');
    expect(canLeave).toHaveBeenCalledTimes(1);

    answer?.(false);
  });

  it('aborts a different pending target and ignores its late answer', async () => {
    const signals: AbortSignal[] = [];
    const answers: Array<(value: boolean) => void> = [];
    const canLeave = vi.fn(({signal}: {signal: AbortSignal}) => {
      signals.push(signal);

      return new Promise<boolean>((resolve) => answers.push(resolve));
    });
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const firstProceed = vi.fn();
    const secondProceed = vi.fn();

    service.register('draft-page', Symbol('page'), {canLeave});

    service.request({key: 'push:/one', plugin: null}, firstProceed);
    service.request({key: 'push:/two', plugin: null}, secondProceed);

    expect(signals[0]?.aborted).toBe(true);
    answers[0]?.(true);
    answers[1]?.(true);

    await vi.waitFor(() => expect(secondProceed).toHaveBeenCalledTimes(1));
    expect(firstProceed).not.toHaveBeenCalled();
  });

  it.each([
    {name: 'own-page navigation', kind: 'navigation' as const},
    {name: 'own-page navigation during logout', kind: 'logout' as const},
  ])('does not abort a pending check for $name', async ({kind}) => {
    let answer: ((value: boolean) => void) | undefined;
    let signal: AbortSignal | undefined;
    const canLeave = vi.fn((check: {signal: AbortSignal}) => {
      signal = check.signal;

      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    });
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const proceed = vi.fn();

    service.register('draft-page', Symbol('page'), {canLeave});

    const logoutResult = kind === 'logout'
      ? service.requestLogout()
      : undefined;

    if (kind === 'navigation') {
      expect(service.request({key: 'push:/settings', plugin: null}, proceed)).toBe('held');
    }

    expect(service.request({key: 'push:/draft?tab=details', plugin: 'draft-page'}, vi.fn())).toBe('pass');
    expect(signal?.aborted).toBe(false);

    answer?.(true);

    if (kind === 'logout') {
      await expect(logoutResult).resolves.toBe(true);
    } else {
      await vi.waitFor(() => expect(proceed).toHaveBeenCalledTimes(1));
    }

    expect(canLeave).toHaveBeenCalledTimes(1);
  });

  it.each([
    {name: 'a request to another page', kind: 'navigation' as const},
    {name: 'logout', kind: 'logout' as const},
  ])('aborts a pending check after its guards unregister when $name passes without a guard', async ({kind}) => {
    let answer: ((value: boolean) => void) | undefined;
    let signal: AbortSignal | undefined;
    const canLeave = vi.fn((check: {signal: AbortSignal}) => {
      signal = check.signal;

      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    });
    const proceed = vi.fn();
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const unregister = service.register('draft-page', Symbol('page'), {canLeave});

    service.request({key: 'history:segment:1', plugin: null}, proceed);
    unregister();

    if (kind === 'logout') {
      await expect(service.requestLogout()).resolves.toBe(true);
    } else {
      expect(service.request({key: 'push:/other', plugin: null}, vi.fn())).toBe('pass');
    }

    answer?.(true);
    await Promise.resolve();

    expect(signal?.aborted).toBe(true);
    expect(proceed).not.toHaveBeenCalled();
  });

  it('keeps a traversal pass through a no-check navigation to one of its guard owners', async () => {
    let answer: ((value: boolean) => void) | undefined;
    const canLeave = vi.fn(() =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    );
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const proceed = vi.fn();

    service.register('draft-page', Symbol('page'), {canLeave});
    expect(service.request({key: 'history:segment:1', plugin: null, historyTraversal: true}, proceed)).toBe('held');
    answer?.(true);
    await vi.waitFor(() => expect(proceed).toHaveBeenCalledTimes(1));

    expect(service.request({key: 'push:/draft?tab=details', plugin: 'draft-page'}, vi.fn())).toBe('pass');
    expect(service.request({key: 'history:segment:1', plugin: null, historyTraversal: true}, vi.fn())).toBe('pass');
    expect(canLeave).toHaveBeenCalledTimes(1);
  });

  it('drops a traversal pass when the next traversal targets a different entry', async () => {
    const answers: Array<(value: boolean) => void> = [];
    const canLeave = vi.fn(() =>
      new Promise<boolean>((resolve) => {
        answers.push(resolve);
      })
    );
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const firstProceed = vi.fn();

    service.register('draft-page', Symbol('page'), {canLeave});

    expect(service.request({key: 'history:segment:1', plugin: null, historyTraversal: true}, firstProceed)).toBe(
      'held',
    );
    answers[0]?.(true);
    await vi.waitFor(() => expect(firstProceed).toHaveBeenCalledTimes(1));

    expect(
      service.request({key: 'history:segment:0', plugin: 'draft-page', historyTraversal: true}, vi.fn()),
    ).toBe('pass');
    expect(service.request({key: 'history:segment:1', plugin: null, historyTraversal: true}, vi.fn())).toBe('held');

    answers[1]?.(false);
  });

  it('aborts a pending check when its scope is disposed', async () => {
    let answer: ((value: boolean) => void) | undefined;
    let signal: AbortSignal | undefined;
    const canLeave = vi.fn((check: {signal: AbortSignal}) => {
      signal = check.signal;

      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    });
    const confirmOnError = vi.fn(() => Promise.resolve(true));
    const proceed = vi.fn();
    const scope = Symbol('page');
    const service = createLeaveGuardService({hasRoute: () => true, confirmOnError, logError: vi.fn()});

    const unregister = service.register('draft-page', scope, {canLeave});

    service.request({key: 'push:/settings', plugin: null}, proceed);
    unregister();
    service.disposeScope(scope);
    answer?.(true);

    await Promise.resolve();

    expect(signal?.aborted).toBe(true);
    expect(proceed).not.toHaveBeenCalled();
    expect(confirmOnError).not.toHaveBeenCalled();
  });

  it('finishes a pending check from its guard snapshot after unregister', async () => {
    let answer: ((value: boolean) => void) | undefined;
    let signal: AbortSignal | undefined;
    const canLeave = vi.fn((check: {signal: AbortSignal}) => {
      signal = check.signal;

      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    });
    const proceed = vi.fn();
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const unregister = service.register('draft-page', Symbol('page'), {canLeave});

    service.request({key: 'push:/settings', plugin: null}, proceed);
    unregister();
    answer?.(true);

    await vi.waitFor(() => expect(proceed).toHaveBeenCalledTimes(1));
    expect(signal?.aborted).toBe(false);
    expect(canLeave).toHaveBeenCalledTimes(1);
  });

  it('allows unload checks without calling in-app guards', () => {
    const canLeave = vi.fn(() => false);
    const canUnload = vi.fn(() => false);
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });

    service.register('draft-page', Symbol('page'), {canLeave, canUnload});

    expect(service.mayUnload()).toBe(false);
    expect(canLeave).not.toHaveBeenCalled();
    expect(canUnload).toHaveBeenCalledTimes(1);
  });

  it('logs an unload check error and allows the browser to close', () => {
    const error = new Error('unload check failed');
    const logError = vi.fn();
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError,
    });

    service.register(
      'draft-page',
      Symbol('page'),
      {
        canUnload: () => {
          throw error;
        },
      },
    );

    expect(service.mayUnload()).toBe(true);
    expect(logError).toHaveBeenCalledWith(error);
  });

  it('returns the leave decision for logout requests', async () => {
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });

    service.register('draft-page', Symbol('page'), {canLeave: () => false});

    await expect(service.requestLogout()).resolves.toBe(false);
  });

  it('captures the raw same-origin link query until the router handles the click', () => {
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const removeListener = service.install(window);
    const anchor = document.createElement('a');

    anchor.href = '/settings?node=007#details';

    document.body.appendChild(anchor);
    anchor.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=7', hash: '#details'})).toEqual({
      pathname: '/settings',
      search: '?node=007',
      hash: '#details',
    });

    removeListener();
    anchor.remove();
  });

  it('leaves a captured click record until normalized search and hash match', () => {
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const removeListener = service.install(window);
    const anchor = document.createElement('a');

    anchor.href = '/settings?node=007#details';

    document.body.appendChild(anchor);
    anchor.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    expect(service.takeRawLink({pathname: '/other', normalizedSearch: '?node=7', hash: '#details'})).toBeUndefined();
    expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=8', hash: '#details'})).toBeUndefined();
    expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=7', hash: '#wrong'})).toBeUndefined();
    expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=7', hash: '#details'})).toEqual({
      pathname: '/settings',
      search: '?node=007',
      hash: '#details',
    });
    expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=7', hash: '#details'})).toBeUndefined();

    removeListener();
    anchor.remove();
  });

  it('keeps click and traversal markers through microtasks and clears them on timer fallback', async () => {
    vi.useFakeTimers();

    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const removeListener = service.install(window);
    const anchor = document.createElement('a');

    anchor.href = '/settings?node=007';

    document.body.appendChild(anchor);

    try {
      anchor.dispatchEvent(new MouseEvent('click', {bubbles: true}));
      await Promise.resolve();

      expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=7', hash: ''})?.search).toBe(
        '?node=007',
      );

      anchor.dispatchEvent(new MouseEvent('click', {bubbles: true}));
      vi.runOnlyPendingTimers();

      expect(service.takeRawLink({pathname: '/settings', normalizedSearch: '?node=7', hash: ''})).toBeUndefined();

      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();

      expect(service.takeTraversal()).toBe(true);
      expect(service.takeTraversal()).toBe(false);

      window.dispatchEvent(new PopStateEvent('popstate'));
      vi.runOnlyPendingTimers();

      expect(service.takeTraversal()).toBe(false);
    } finally {
      removeListener();
      anchor.remove();
    }
  });

  it('installs and removes beforeunload prompting with the service', () => {
    const canUnload = vi.fn(() => false);
    const service = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });

    service.register('draft-page', Symbol('page'), {canUnload});

    const remove = service.install(window);
    const event = new Event('beforeunload', {cancelable: true}) as BeforeUnloadEvent;

    window.dispatchEvent(event);

    expect(canUnload).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(event.returnValue).toBe('');

    remove();
    canUnload.mockClear();
    window.dispatchEvent(new Event('beforeunload', {cancelable: true}));

    expect(canUnload).not.toHaveBeenCalled();
  });
});
