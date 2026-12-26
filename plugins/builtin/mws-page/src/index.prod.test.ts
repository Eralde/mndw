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
import {createInstance} from './index.prod';
import {fakeBackend} from './test-support/fake-backend';
import {FakePluginStorage} from './test-support/plugin-storage.fake';
import enCatalog from '../i18n/en.json';

const fixtures: Array<{unmount(): void}> = [];

function fakeContext(backend: BackendClient | null = null): {ctx: PluginContext; queue: ReturnType<typeof vi.fn>} {
  const queue = vi.fn(() => of({}));
  const fixture = createTestPluginContext({
    kind: 'page',
    backend: backend ?? undefined,
    i18n: createTestI18n(enCatalog),
    instanceId: 'test',
    device: {rci: {queue}},
  });

  fixtures.push(fixture);

  const context = Object.create(null) as Record<string, unknown>;
  const descriptors = Object.getOwnPropertyDescriptors(fixture.context);

  for (const descriptor of Object.values(descriptors)) {
    descriptor.configurable = true;
  }

  Object.defineProperties(context, descriptors);
  Object.defineProperty(
    context,
    'storage',
    {
      enumerable: true,
      value: {instance: new FakePluginStorage(), shared: fixture.context.storage.shared},
    },
  );
  Object.defineProperty(
    context,
    'overlay',
    {
      enumerable: true,
      value: {open: vi.fn(), createLayer: vi.fn(), closeAll: vi.fn()},
    },
  );

  return {ctx: Object.freeze(context) as unknown as PluginContext, queue};
}

describe('production createInstance', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await resolveComponentResources((url: string) => {
      if (url.endsWith('app.component.html')) {
        return Promise.resolve(appTemplate);
      }

      if (url.endsWith('app.component.scss')) {
        return Promise.resolve(appStyles);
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

  it('uses live RCI even when large mock query is present', async () => {
    window.history.replaceState({}, '', '/mws?mock=large&extenders=3&clients=7');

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
