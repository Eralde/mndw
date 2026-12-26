import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import type {BackendClient, PluginContext} from '@mndw/sdk';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import drawerStyles from './components/node-drawer/node-drawer.component.scss?raw';
import drawerTemplate from './components/node-drawer/node-drawer.component.html?raw';
import clientsTableStyles from './components/clients-table/clients-table.component.scss?raw';
import clientsTableTemplate from './components/clients-table/clients-table.component.html?raw';
import nodesTableStyles from './components/nodes-table/nodes-table.component.scss?raw';
import nodesTableTemplate from './components/nodes-table/nodes-table.component.html?raw';
import graphStyles from './components/mws-graph/mws-graph.component.scss?raw';
import appStyles from './app/app.component.scss?raw';
import appTemplate from './app/app.component.html?raw';
import badgeStyles from './app/extra-features-badge.component.scss?raw';
import badgeTemplate from './app/extra-features-badge.component.html?raw';
import {createInstance} from './index';
import {fakeBackend} from './test-support/fake-backend';
import {FakePluginStorage} from './test-support/plugin-storage.fake';
import enCatalog from '../i18n/en.json';

const fixtures: Array<{unmount(): void}> = [];

function fakeContext(backend: BackendClient | null = null): {
  ctx: PluginContext;
  closeAll: ReturnType<typeof vi.fn>;
  setTheme: (theme: 'light' | 'dark') => void;
  queue: ReturnType<typeof vi.fn>;
  page: ReturnType<typeof createTestPluginContext>['page'];
} {
  const closeAll = vi.fn();
  const queue = vi.fn(() => of({}));
  const fixture = createTestPluginContext({
    kind: 'page',
    backend: backend ?? undefined,
    i18n: createTestI18n(enCatalog),
    instanceId: 'test',
    device: {rci: {queue}},
  });

  fixtures.push(fixture);

  const ctx = Object.create(null) as Record<string, unknown>;

  const descriptors = Object.getOwnPropertyDescriptors(fixture.context);

  for (const descriptor of Object.values(descriptors)) {
    descriptor.configurable = true;
  }

  Object.defineProperties(ctx, descriptors);
  Object.defineProperty(
    ctx,
    'storage',
    {
      enumerable: true,
      value: {instance: new FakePluginStorage(), shared: fixture.context.storage.shared},
    },
  );
  Object.defineProperty(ctx, 'overlay', {enumerable: true, value: {open: vi.fn(), createLayer: vi.fn(), closeAll}});

  return {
    ctx: Object.freeze(ctx) as unknown as PluginContext,
    closeAll,
    setTheme: (theme): void => fixture.setTheme(theme),
    queue,
    page: fixture.page,
  };
}

describe('createInstance', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await resolveComponentResources((url: string) => {
      if (url.endsWith('app.component.html')) {
        return Promise.resolve(appTemplate);
      }

      if (url.endsWith('app.component.scss')) {
        return Promise.resolve(appStyles);
      }

      if (url.endsWith('extra-features-badge.component.html')) {
        return Promise.resolve(badgeTemplate);
      }

      if (url.endsWith('extra-features-badge.component.scss')) {
        return Promise.resolve(badgeStyles);
      }

      if (url.endsWith('mws-graph.component.scss')) {
        return Promise.resolve(graphStyles);
      }

      if (url.endsWith('clients-table.component.html')) {
        return Promise.resolve(clientsTableTemplate);
      }

      if (url.endsWith('clients-table.component.scss')) {
        return Promise.resolve(clientsTableStyles);
      }

      if (url.endsWith('nodes-table.component.html')) {
        return Promise.resolve(nodesTableTemplate);
      }

      if (url.endsWith('nodes-table.component.scss')) {
        return Promise.resolve(nodesTableStyles);
      }

      if (url.endsWith('node-drawer.component.html')) {
        return Promise.resolve(drawerTemplate);
      }

      if (url.endsWith('node-drawer.component.scss')) {
        return Promise.resolve(drawerStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
    vi.useRealTimers();

    for (const fixture of fixtures.splice(0)) {
      fixture.unmount();
    }
  });

  it('resolves after Angular bootstrap and leaves the mount empty after unmount', async () => {
    const {ctx, closeAll, page} = fakeContext();
    const el = document.createElement('div');
    const mounting = createInstance(el, ctx);

    expect(typeof mounting.then).toBe('function');

    const instance = await mounting;
    const afterTitleSlot = page.slots.afterTitle;

    expect(afterTitleSlot?.querySelector('.extra-features-badge')).not.toBeNull();

    instance.unmount();

    expect(el.childNodes.length).toBe(0);
    expect(afterTitleSlot?.querySelector('.extra-features-badge')).toBeNull();
    expect(closeAll).toHaveBeenCalledOnce();
    expect(ctx.appearance.theme).toBe('light');
  });

  it('mounts the app and tears it down on unmount', async () => {
    const {ctx, closeAll} = fakeContext();
    const el = document.createElement('div');
    const setAttribute = vi.spyOn(el, 'setAttribute');
    const instance = await createInstance(el, ctx);

    await vi.waitFor(() => {
      expect(el.querySelector('mws-map-app, .mws-page')).not.toBeNull();
    });

    expect(setAttribute.mock.calls.filter(([name]) => name === 'aria-label')).toHaveLength(1);
    instance.unmount();
    expect(el.childNodes.length).toBe(0);
    expect(closeAll).toHaveBeenCalledOnce();
  });

  it('reflects the host theme on the mount element and follows changes', async () => {
    const {ctx, setTheme} = fakeContext();
    const el = document.createElement('div');
    const instance = await createInstance(el, ctx);

    expect(el.dataset.mndwTheme).toBe('light');

    setTheme('dark');
    expect(el.dataset.mndwTheme).toBe('dark');
    instance.unmount();
    setTheme('light');
    expect(el.dataset.mndwTheme).toBe('dark');
  });

  it('activates parameterized large mock mode from the URL', async () => {
    window.history.replaceState({}, '', '/mws?mock=large&extenders=3&clients=7');

    const call = vi.fn();
    const backend = fakeBackend(call);
    const {ctx, queue} = fakeContext(backend);
    const el = document.createElement('div');
    const instance = await createInstance(el, ctx);

    await vi.waitFor(() => {
      expect(el.textContent).toContain('Mock data: 3 extenders · 7 clients');
    });

    expect(queue).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    instance.unmount();
  });

  it('uses live RCI service when mock query is absent', async () => {
    window.history.replaceState({}, '', '/mws');

    const call = vi.fn(() =>
      Promise.resolve({lastRefreshAt: new Date().toISOString(), persistentAvailable: true, persistentSessions: []})
    );
    const backend = fakeBackend(call);
    const {ctx, queue} = fakeContext(backend);
    const el = document.createElement('div');
    const instance = await createInstance(el, ctx);

    await vi.waitFor(() => {
      expect(queue).toHaveBeenCalled();
    });
    await vi.waitFor(() => {
      expect(call).toHaveBeenCalledWith('nodes', {as: 'json', signal: expect.any(AbortSignal)});
    });

    instance.unmount();
  });
});
