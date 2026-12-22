// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {LoadedPlugin} from '../runtime/plugin-registry.js';
import type {PluginMountHandle} from '../runtime/plugin-lifecycle.js';
import type {SandboxReloadDetail} from '../runtime/sandbox-loader.js';
import type {PageContextHost, PageHeader} from './page-header.js';
import {PageMountCoordinator, type PageMountRequest} from './page-mount-coordinator.svelte.js';

interface FakeMount {
  request: PageMountRequest;
  handle: PluginMountHandle;
  settle(ready: boolean): void;
  paths(): string[];
}

function plugin(name: string): LoadedPlugin {
  return {entry: {name, type: 'page'}, module: {}} as unknown as LoadedPlugin;
}

function setup(known: Record<string, LoadedPlugin>, routed = true) {
  const mounts: FakeMount[] = [];
  const pageMounts: PageContextHost[] = [];
  const unsubscribeTheme = vi.fn();
  const host = document.createElement('div');
  const createMount = vi.fn((_pluginName: string) => {
    const page: PageContextHost = {
      setTitle: vi.fn(),
      setActions: vi.fn(),
      useHeaderSlot: vi.fn(() => document.createElement('div')),
      clear: vi.fn(),
    };

    pageMounts.push(page);

    return page;
  });
  const pageHeader: PageHeader = {
    setTheme: vi.fn(),
    dispose: vi.fn(),
    createMount,
  };
  const coordinator = new PageMountCoordinator({
    getPlugin: (name) => known[name],
    getRouteDefinition: (name) => routed ? {name, route: `/${name}`} : undefined,
    getNavigate: () => undefined,
    getLocation: () => ({search: '', hash: ''}),
    theme: {getTheme: () => 'dark', subscribeTheme: () => unsubscribeTheme},
    mount: (request) => {
      let settle!: (ready: boolean) => void;
      const ready = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      const seen: string[] = [];

      request.controller.pageRoute.childPath$.subscribe((path) => seen.push(path));

      const handle: PluginMountHandle = {getMounted: () => null, dispose: vi.fn(), whenReady: () => ready};

      mounts.push({request, handle, settle, paths: () => seen});

      return handle;
    },
  });

  coordinator.attach(host);
  coordinator.setPageHeader(pageHeader);

  return {coordinator, host, mounts, pageMounts, pageHeader, createMount, unsubscribeTheme};
}

function reload(coordinator: PageMountCoordinator, next: LoadedPlugin, prior: LoadedPlugin): Promise<boolean> {
  let result: Promise<boolean> | undefined;
  const detail: SandboxReloadDetail = {
    pluginName: next.entry.name,
    next,
    prior,
    register: (promise) => {
      result = promise;
    },
  };

  coordinator.handleSandboxReload(detail);

  if (result === undefined) {
    throw new Error('Reload was not registered');
  }

  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PageMountCoordinator', () => {
  it('does not mount a target set while detached', () => {
    const pageA = plugin('page-a');
    const {coordinator, mounts} = setup({'page-a': pageA});

    coordinator.detach();
    coordinator.setTarget('page-a', '');

    expect(mounts).toHaveLength(0);
    expect(coordinator.status).toBe('none');
    coordinator.dispose();
  });

  it('mounts nothing and shows no status for a page without a route definition', () => {
    const pageA = plugin('page-a');
    const {coordinator, host, mounts, unsubscribeTheme} = setup({'page-a': pageA}, false);

    coordinator.setTarget('page-a', '');
    vi.advanceTimersByTime(60_000);

    expect(mounts).toHaveLength(0);
    expect(coordinator.status).toBe('none');
    expect(host.children).toHaveLength(0);
    expect(unsubscribeTheme).toHaveBeenCalledOnce();
    coordinator.dispose();
  });

  it('starts a hot-reload candidate with the current child path', () => {
    const pageA = plugin('page-a');
    const {coordinator, mounts} = setup({'page-a': pageA});

    coordinator.setTarget('page-a', '');
    coordinator.setPath('page-a', '/clients');
    void reload(coordinator, plugin('page-a'), pageA);

    expect(mounts.at(-1)?.paths()).toEqual(['/clients']);
    coordinator.dispose();
  });

  it('rolls back with the current child path', async () => {
    const pageA = plugin('page-a');
    const {coordinator, mounts} = setup({'page-a': pageA});

    coordinator.setTarget('page-a', '');
    coordinator.setPath('page-a', '/clients');
    void reload(coordinator, plugin('page-a'), pageA);
    mounts[1]?.settle(false);
    await vi.waitFor(() => expect(mounts).toHaveLength(3));

    expect(mounts[2]?.paths()).toEqual(['/clients']);
    coordinator.dispose();
  });

  it('creates one page header mount for the live page, hot-reload candidate, and rollback', async () => {
    const pageA = plugin('page-a');
    const {coordinator, mounts, pageMounts, createMount} = setup({'page-a': pageA});

    coordinator.setTarget('page-a', '');

    const result = reload(coordinator, plugin('page-a'), pageA);

    mounts[1]?.settle(false);
    await vi.waitFor(() => expect(mounts).toHaveLength(3));

    expect(pageMounts).toHaveLength(3);
    expect(mounts.map(({request}) => request.page)).toEqual(pageMounts);
    expect(new Set(pageMounts).size).toBe(3);
    expect(createMount.mock.calls).toEqual([['page-a'], ['page-a'], ['page-a']]);
    mounts[2]?.settle(true);
    expect(await result).toBe(false);
    coordinator.dispose();
  });

  it('feeds a child-path change to the controller of a mount that is still pending', () => {
    const {coordinator, mounts} = setup({'page-a': plugin('page-a')});

    coordinator.setTarget('page-a', '');
    coordinator.setPath('page-a', '/clients');

    expect(mounts).toHaveLength(1);
    expect(mounts[0]?.paths()).toEqual(['', '/clients']);
    coordinator.dispose();
  });
});

describe.each([
  ['Retry', (coordinator: PageMountCoordinator) => coordinator.retry()],
  [
    'a second reload',
    (coordinator: PageMountCoordinator) => void reload(coordinator, plugin('page-a'), plugin('page-a')),
  ],
])('a failing candidate superseded by %s', (_name, supersede) => {
  it('leaves the newer mount alone and still reports its own failure', async () => {
    const pageA = plugin('page-a');
    const {coordinator, host, mounts} = setup({'page-a': pageA});

    coordinator.setTarget('page-a', '');
    mounts[0]?.settle(true);
    await Promise.resolve();

    const result = reload(coordinator, plugin('page-a'), pageA);

    supersede(coordinator);
    expect(mounts).toHaveLength(3);

    mounts[1]?.settle(false);
    await vi.advanceTimersByTimeAsync(0);

    expect(mounts).toHaveLength(3);
    expect(mounts[2]?.handle.dispose).not.toHaveBeenCalled();
    expect(host.children).toHaveLength(1);
    expect(host.firstElementChild).toBe(mounts[2]?.request.child);
    expect(await result).toBe(false);
    coordinator.dispose();
  });
});

describe('a superseded mount that settles late', () => {
  it.each([true, false])('leaves the current mount status alone (ready=%s)', async (ready) => {
    const {coordinator, mounts} = setup({'page-a': plugin('page-a'), 'page-b': plugin('page-b')});

    coordinator.setTarget('page-a', '');
    coordinator.setTarget('page-b', '');
    mounts[0]?.settle(ready);
    await Promise.resolve();
    vi.advanceTimersByTime(300);

    expect(coordinator.status).toBe('loading');
    expect(coordinator.statusPlugin?.entry.name).toBe('page-b');
    coordinator.dispose();
  });
});
