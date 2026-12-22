// @vitest-environment happy-dom
import {flushSync} from 'svelte';
import {NEVER, Subject} from 'rxjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import type {OverlayService, PluginContext, PluginRciManager, RciBackgroundProcess} from '@mndw/sdk';
import enCatalog from '../i18n/en.json';
import {createInstance} from './index';

afterEach(() => vi.restoreAllMocks());

function context(): {
  pluginContext: PluginContext;
  queue: ReturnType<typeof vi.fn>;
  queueBackgroundProcess: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  page: ReturnType<typeof createTestPluginContext>['page'];
} {
  const fixture = createTestPluginContext({kind: 'page'});
  const abort = vi.fn(() => true);
  const process = {
    data$: NEVER,
    done$: new Subject(),
    state$: new Subject(),
    abort,
  } as unknown as RciBackgroundProcess;
  const queue = vi.fn(() => NEVER);
  const queueBackgroundProcess = vi.fn(() => process);

  return {
    pluginContext: {
      kind: 'page',
      device: {rci: {queue, queueBackgroundProcess} as unknown as PluginRciManager},
      overlay: {} as OverlayService,
      i18n: createTestI18n(enCatalog),
      timers: fixture.context.timers,
      page: fixture.context.page,
    } as unknown as PluginContext,
    queue,
    queueBackgroundProcess,
    abort,
    page: fixture.page,
  };
}

describe('createInstance', () => {
  it('mounts into supplied container, registers frame actions, and exposes unmount', () => {
    const host = document.createElement('div');

    document.body.appendChild(host);

    const setup = context();
    const instance = createInstance(host, setup.pluginContext);

    flushSync();

    expect(host.querySelector('[data-system-log-page]')).not.toBeNull();
    expect(setup.queue).toHaveBeenCalledWith({
      path: 'show.log',
      data: {'once': true, 'max-lines': 500},
    });
    expect(setup.queueBackgroundProcess).toHaveBeenCalledWith({
      path: 'show.log',
      data: {'max-lines': 500},
    });
    expect(setup.page.actions.map((action) => action.label)).toEqual(['Download log', 'Clear log']);
    expect(setup.page.actions[0]?.showLabel).toBe(true);
    expect(setup.page.actions[1]?.showLabel).toBe(true);
    expect(setup.page.actions[0]?.danger).toBeUndefined();
    expect(setup.page.actions[1]?.danger).toBe(true);
    instance.unmount();
    expect(setup.abort).toHaveBeenCalled();
    expect(host.querySelector('[data-system-log-page]')).toBeNull();
    host.remove();
  });
});
