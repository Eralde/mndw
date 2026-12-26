import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import type {PluginRciManager} from '@mndw/sdk';
import type {RawMwsMember} from './api/rci.types';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import widgetStyles from './components/mws-summary-widget/mws-summary-widget.component.scss?raw';
import widgetTemplate from './components/mws-summary-widget/mws-summary-widget.component.html?raw';
import {createInstance} from './index';
import {loadFixture} from './fixtures/load';
import {fakeBackend} from './test-support/fake-backend';
import {HOST} from './test-support/mws-data-test-support';
import enCatalog from '../i18n/en.json';

const fixtures: Array<{unmount(): void}> = [];

describe('mws summary widget instance', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await resolveComponentResources((url: string) => {
      if (url.endsWith('mws-summary-widget.component.html')) {
        return Promise.resolve(widgetTemplate);
      }

      if (url.endsWith('mws-summary-widget.component.scss')) {
        return Promise.resolve(widgetStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
  });

  afterEach(() => {
    vi.useRealTimers();

    for (const fixture of fixtures.splice(0)) {
      fixture.unmount();
    }
  });

  it('mounts the summary without the page or an mwsd request, and opens the MWS page', async () => {
    const memberFixture = loadFixture<RawMwsMember[]>('show-mws-member.json');
    let updateAvailable = true;
    const backendCall = vi.fn(() =>
      Promise.resolve({lastRefreshAt: new Date().toISOString(), persistentAvailable: true, persistentSessions: []})
    );
    const queue = vi.fn((query: {path: string}) => {
      if (query.path === 'show.mws.member') {
        return of(
          updateAvailable
            ? memberFixture
            : memberFixture.map((member) => ({...member, 'fw-update-available': false})),
        );
      }

      if (query.path === 'show.device-list') {
        return of(loadFixture('show-device-list.json'));
      }

      if (query.path === 'show.version') {
        return of(loadFixture('show-version.json'));
      }

      if (query.path === 'show.interface') {
        return of(loadFixture('show-interface-bridge0.json'));
      }

      throw new Error(`unexpected RCI request: ${query.path}`);
    });
    const backend = fakeBackend(backendCall);
    const fixture = createTestPluginContext({
      kind: 'widget',
      backend,
      i18n: createTestI18n(enCatalog),
      device: {
        info: {...HOST, hasComponent: (name) => name === 'mws'},
        rci: {queue: queue as unknown as PluginRciManager['queue']},
      },
    });

    fixtures.push(fixture);

    const el = document.createElement('div');

    document.body.append(el);

    const instance = await createInstance(el, fixture.context);

    await vi.waitFor(() => {
      expect(queue).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(el.textContent).toContain('3 / 3');
    });

    expect(el.querySelector('mws-map-app')).toBeNull();

    const cardBody = el.querySelector('.mws-summary-card');
    const openButton = el.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>('mndw-button');

    expect(cardBody?.localName).toBe('div');
    expect(cardBody).not.toBeInstanceOf(HTMLButtonElement);
    cardBody?.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(fixture.navigationCalls).toHaveLength(0);
    expect(el.querySelectorAll('.summary-value')[1]?.textContent?.trim()).toBe('1');
    expect(el.textContent).toContain('Firmware update available: 1');
    expect(openButton?.textContent?.trim()).toBe('Open MWS');

    await openButton?.updateComplete;

    const nativeButton = openButton?.shadowRoot?.querySelector('button');

    expect(nativeButton?.tabIndex).toBe(0);
    expect(backendCall).not.toHaveBeenCalled();
    expect(queue.mock.calls.map(([query]) => query.path)).toEqual(['show.mws.member', 'show.device-list']);

    updateAvailable = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(el.textContent).toContain('All fine');
    });

    openButton?.click();
    expect(fixture.navigationCalls).toContainEqual({kind: 'plugin-page', plugin: 'mws-page'});

    instance.unmount();
    el.remove();
  });
});
