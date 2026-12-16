// @vitest-environment happy-dom
import type {HooksContext} from 'sv-router';
import {describe, expect, it, vi} from 'vitest';
import type {LeaveTarget} from '../services/leave-guard/leave-guard.service.js';
import {createLeaveHooks} from './leave-hooks.js';

function context(overrides: Partial<HooksContext> = {}): HooksContext {
  return {
    pathname: '/settings',
    meta: {},
    search: {},
    hash: '',
    ...overrides,
  } as HooksContext;
}

describe('leave hooks', () => {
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

    expect(navigate).toHaveBeenCalledWith('/settings', {
      search: '?node=007',
      hash: '#details',
      replace: undefined,
      state: undefined,
      scrollToTop: undefined,
      viewTransition: undefined,
    });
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
});
