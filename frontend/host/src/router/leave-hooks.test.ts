// @vitest-environment happy-dom
import type {HooksContext} from 'sv-router';
import {expect, it, vi} from 'vitest';
import {HistoryPosition, type HistoryPositionAdapter} from './history-position.js';
import type {LeaveTarget} from '../services/leave-guard/leave-guard.service.js';
import {createLeaveHooks} from './leave-hooks.js';

class FakeHistory implements HistoryPositionAdapter {
  public state: unknown = {};
  public readonly pendingGo: number[] = [];
  public readonly go = vi.fn((delta: number): void => {
    this.pendingGo.push(delta);
  });
  public readonly replaceState = vi.fn((state: unknown, _unused: string): void => {
    this.state = state;
  });

  public deliverGo(state: unknown): void {
    if (this.pendingGo.shift() === undefined) {
      throw new Error('No queued history traversal');
    }

    this.state = state;

    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

function context(overrides: Partial<HooksContext> = {}): HooksContext {
  return {
    pathname: '/settings',
    meta: {},
    search: {},
    hash: '',
    ...overrides,
  } as HooksContext;
}

function stateAt(position: number): {mndwHistory: {segment: string; position: number}} {
  return {mndwHistory: {segment: 'segment', position}};
}

function installPopstateRouter(
  hooks: ReturnType<typeof createLeaveHooks>,
  marker: {value: boolean},
): () => void {
  const recordTraversal = (): void => {
    marker.value = true;
  };
  const routePopstate = (): void => {
    const routeContext = context();

    try {
      void hooks.beforeLoad?.(routeContext);
      void hooks.afterLoad?.(routeContext);
    } catch (error) {
      void hooks.onError?.(error, routeContext);
    }
  };

  window.addEventListener('popstate', recordTraversal, true);
  window.addEventListener('popstate', routePopstate);

  return () => {
    window.removeEventListener('popstate', recordTraversal, true);
    window.removeEventListener('popstate', routePopstate);
  };
}

it('throws the held sentinel only when the guard service holds navigation', () => {
  let hold = true;
  const request = vi.fn((): 'held' | 'pass' => hold ? 'held' : 'pass');
  const hooks = createLeaveHooks({
    request,
    getPageTable: () => ({baseRouteOf: () => undefined, pluginNameOf: () => undefined}),
    takeRawLink: () => undefined,
    takeTraversal: () => false,
    navigate: vi.fn(),
    logError: vi.fn(),
  });

  expect(() => hooks.beforeLoad?.(context())).toThrow();

  hold = false;

  expect(() => hooks.beforeLoad?.(context())).not.toThrow();
});

it('swallows the private held sentinel in the router error hook', () => {
  const hooks = createLeaveHooks({
    request: vi.fn(() => 'held' as const),
    getPageTable: () => ({baseRouteOf: () => undefined, pluginNameOf: () => undefined}),
    takeRawLink: () => undefined,
    takeTraversal: () => false,
    navigate: vi.fn(),
    logError: vi.fn(),
  });
  let held: unknown;

  try {
    void hooks.beforeLoad?.(context());
  } catch (error) {
    held = error;
  }

  expect(() => hooks.onError?.(held, context())).not.toThrow();
});

it('uses the captured raw query and hash when retrying a held link', () => {
  let proceed: (() => void) | undefined;
  const navigate = vi.fn();
  const request = vi.fn((_target: LeaveTarget, callback: () => void): 'held' => {
    proceed = callback;

    return 'held';
  });
  const hooks = createLeaveHooks({
    request,
    getPageTable: () => ({
      baseRouteOf: () => '/draft',
      pluginNameOf: (route) => route === '/draft' ? 'draft-page' : undefined,
    }),
    takeRawLink: () => ({pathname: '/settings', search: '?node=007', hash: '#details'}),
    takeTraversal: () => false,
    navigate,
    logError: vi.fn(),
  });

  expect(() => hooks.beforeLoad?.(context({pathname: '/settings', search: {node: 7}, hash: '#details'}))).toThrow();
  proceed?.();

  expect(navigate).toHaveBeenCalledWith(
    '/settings',
    {
      search: '?node=007',
      hash: '#details',
      replace: undefined,
      state: undefined,
      scrollToTop: undefined,
      viewTransition: undefined,
    },
  );
  expect(request).toHaveBeenCalledWith(
    {key: 'push:/settings?node=7#details', plugin: null},
    expect.any(Function),
  );
});

it('passes browser traversals without asking guards or replaying a push', () => {
  const request = vi.fn((): 'pass' | 'held' => 'held');
  const takeRawLink = vi.fn();
  const navigate = vi.fn();
  const takeTraversal = vi.fn(() => true);
  const hooks = createLeaveHooks({
    request,
    getPageTable: () => ({baseRouteOf: () => '/draft', pluginNameOf: () => 'draft-page'}),
    takeRawLink,
    takeTraversal,
    navigate,
    logError: vi.fn(),
  });

  expect(() => hooks.beforeLoad?.(context({pathname: '/settings'}))).not.toThrow();
  expect(takeTraversal).toHaveBeenCalledTimes(1);
  expect(takeRawLink).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

it('replays an immediately allowed traversal only after the restore popstate arrives', () => {
  const history = new FakeHistory();
  const historyPosition = new HistoryPosition(history, () => 'segment');

  historyPosition.afterLoad({replace: false, traversal: false});

  history.state = {};

  historyPosition.afterLoad({replace: false, traversal: false});

  let replay: (() => void) | undefined;
  let requestCount = 0;
  const request = vi.fn((_target: LeaveTarget, proceed: () => void): 'pass' | 'held' => {
    requestCount += 1;

    if (requestCount === 1) {
      replay = proceed;

      return 'held';
    }

    return 'pass';
  });
  const traversalMarker = {value: false};
  const hooks = createLeaveHooks({
    request,
    getPageTable: () => ({
      baseRouteOf: (plugin) => plugin === 'draft-page' ? '/draft' : undefined,
      pluginNameOf: (route) => route === '/draft' ? 'draft-page' : undefined,
    }),
    takeRawLink: () => undefined,
    takeTraversal: () => {
      const result = traversalMarker.value;

      traversalMarker.value = false;

      return result;
    },
    navigate: vi.fn(),
    logError: vi.fn(),
    historyPosition,
    getLocation: () => ({pathname: '/draft', search: '', hash: ''}),
  });
  const removePopstateRouter = installPopstateRouter(hooks, traversalMarker);

  try {
    history.state = stateAt(0);

    window.dispatchEvent(new PopStateEvent('popstate'));

    expect(history.go).toHaveBeenNthCalledWith(1, 1);
    replay?.();
    expect(history.go).toHaveBeenCalledTimes(1);

    history.deliverGo(stateAt(1));

    expect(history.go).toHaveBeenNthCalledWith(2, -1);
    history.deliverGo(stateAt(0));
    expect(history.state).toEqual(stateAt(0));
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    removePopstateRouter();
  }
});

it('computes a replay delta from the current position after an own-page push', () => {
  const history = new FakeHistory();
  const historyPosition = new HistoryPosition(history, () => 'segment');

  historyPosition.afterLoad({replace: false, traversal: false});

  history.state = {};

  historyPosition.afterLoad({replace: false, traversal: false});

  history.state = {};

  historyPosition.afterLoad({replace: false, traversal: false});

  let replay: (() => void) | undefined;
  let requestCount = 0;
  const request = vi.fn((_target: LeaveTarget, proceed: () => void): 'pass' | 'held' => {
    requestCount += 1;

    if (requestCount === 1) {
      replay = proceed;

      return 'held';
    }

    return 'pass';
  });
  const traversalMarker = {value: false};
  const hooks = createLeaveHooks({
    request,
    getPageTable: () => ({
      baseRouteOf: (plugin) => plugin === 'draft-page' ? '/draft' : undefined,
      pluginNameOf: (route) => route === '/draft' ? 'draft-page' : undefined,
    }),
    takeRawLink: () => undefined,
    takeTraversal: () => {
      const result = traversalMarker.value;

      traversalMarker.value = false;

      return result;
    },
    navigate: vi.fn(),
    logError: vi.fn(),
    historyPosition,
    getLocation: () => ({pathname: '/draft', search: '', hash: ''}),
  });
  const removePopstateRouter = installPopstateRouter(hooks, traversalMarker);

  try {
    history.state = stateAt(1);

    window.dispatchEvent(new PopStateEvent('popstate'));
    history.deliverGo(stateAt(2));

    const ownPageContext = context({pathname: '/draft', hash: '#saved'});

    void hooks.beforeLoad?.(ownPageContext);
    history.state = {};
    void hooks.afterLoad?.(ownPageContext);
    replay?.();

    expect(history.go).toHaveBeenNthCalledWith(1, 1);
    expect(history.go).toHaveBeenNthCalledWith(2, -2);

    history.deliverGo(stateAt(1));
    expect(history.state).toEqual(stateAt(1));
  } finally {
    removePopstateRouter();
  }
});

it('syncs the live history stamp before a normal navigation after an aborted traversal load', () => {
  const history = new FakeHistory();
  const historyPosition = new HistoryPosition(history, () => 'new-segment');
  const hooks = createLeaveHooks({
    request: vi.fn(() => 'pass' as const),
    getPageTable: () => ({baseRouteOf: () => undefined, pluginNameOf: () => undefined}),
    takeRawLink: () => undefined,
    takeTraversal: () => false,
    navigate: vi.fn(),
    logError: vi.fn(),
    historyPosition,
  });

  historyPosition.afterLoad({replace: false, traversal: false});

  history.state = stateAt(3);

  const nextRoute = context({pathname: '/settings'});

  void hooks.beforeLoad?.(nextRoute);
  history.state = {};
  void hooks.afterLoad?.(nextRoute);

  expect(history.state).toEqual(stateAt(4));
});

it('restores a held traversal using the stamped destination and live location', () => {
  const history = new FakeHistory();
  const historyPosition = new HistoryPosition(history, () => 'segment');

  historyPosition.afterLoad({replace: false, traversal: false});

  history.state = {};

  historyPosition.afterLoad({replace: false, traversal: false});

  history.state = {mndwHistory: {segment: 'segment', position: 0}};

  const request = vi.fn((): 'held' => 'held');
  const hooks = createLeaveHooks({
    request,
    getPageTable: () => ({
      baseRouteOf: (plugin) => plugin === 'draft-page' ? '/draft' : undefined,
      pluginNameOf: (route) => route === '/draft' ? 'draft-page' : undefined,
    }),
    takeRawLink: vi.fn(),
    takeTraversal: () => true,
    navigate: vi.fn(),
    logError: vi.fn(),
    historyPosition,
    getLocation: () => ({pathname: '/draft/child', search: '?node=007', hash: '#details'}),
  });

  expect(() => hooks.beforeLoad?.(context({pathname: '/context', search: {stale: true}, hash: '#stale'}))).toThrow();
  expect(request).toHaveBeenCalledWith(
    {key: 'history:segment:0', plugin: 'draft-page', historyTraversal: true},
    expect.any(Function),
  );
  expect(history.go).toHaveBeenCalledWith(1);
});

it('logs router errors but ignores the held-navigation sentinel', async () => {
  const logError = vi.fn();
  const hooks = createLeaveHooks({
    request: vi.fn(() => 'held' as const),
    getPageTable: () => ({baseRouteOf: () => undefined, pluginNameOf: () => undefined}),
    takeRawLink: () => undefined,
    takeTraversal: () => false,
    navigate: vi.fn(),
    logError,
  });
  let held: unknown;
  const error = new Error('router failed');

  try {
    void hooks.beforeLoad?.(context());
  } catch (caught) {
    held = caught;
  }

  await hooks.onError?.(held, context());
  await hooks.onError?.(error, context());

  expect(logError).toHaveBeenCalledTimes(1);
  expect(logError).toHaveBeenCalledWith(error);
});
