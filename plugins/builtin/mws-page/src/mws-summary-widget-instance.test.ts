import {readFileSync} from 'node:fs';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import type {PluginRciManager} from '@mndw/sdk';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import widgetTemplate from './components/mws-summary-widget/mws-summary-widget.component.html?raw';
import {createInstance} from './index';
import {loadFixture} from './fixtures/load';
import {fakeBackend} from './test-support/fake-backend';
import {HOST, fixtureClientsSnapshot, fixtureMwsSnapshot} from './test-support/mws-data-test-support';
import enCatalog from '../i18n/en.json';
import ruCatalog from '../i18n/ru.json';

const fixtures: Array<{unmount(): void}> = [];
const widgetStyles = readFileSync('src/components/mws-summary-widget/mws-summary-widget.component.scss', 'utf8');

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

  it('keeps both locale layouts inside 2-, 3-, and 4-column tile widths', () => {
    expect(widgetStyles).toContain('grid-template-columns: minmax(0, max-content) max-content;');
    expect(widgetStyles).toContain(
      'grid-template-columns: minmax(0, max-content) max-content minmax(0, max-content) max-content;',
    );
    expect(widgetStyles).toContain('overflow: hidden auto;');
    expect(widgetStyles).toContain('text-overflow: ellipsis;');
    expect(widgetStyles).toContain('overflow-wrap: anywhere;');
  });

  it('switches summary layout at 2, 3, and 4 rows without an mwsd request', async () => {
    let updateAvailable = true;
    let offlineMember = true;
    const backendCall = vi.fn(() =>
      Promise.resolve({lastRefreshAt: new Date().toISOString(), persistentAvailable: true, persistentSessions: []})
    );
    const queue = vi.fn((query: {path: string}) => {
      if (query.path === 'show.version') {
        return of(loadFixture('show-version.json'));
      }

      if (query.path === 'show.interface') {
        return of(loadFixture('show-interface-bridge0.json'));
      }

      throw new Error(`unexpected RCI request: ${query.path}`);
    });
    const backend = fakeBackend(backendCall);
    const i18n = createTestI18n(enCatalog);
    const savedMwsSnapshot = fixtureMwsSnapshot();
    const initialMwsSnapshot = {
      ...savedMwsSnapshot,
      extenders: savedMwsSnapshot.extenders.map((node, index) =>
        index === 1
          ? {...node, online: false, link: null}
          : node
      ),
    };
    const fixture = createTestPluginContext({
      kind: 'widget',
      tile: {size: {width: 220, height: 110, grid: {w: 3, h: 3}}},
      backend,
      i18n,
      device: {
        info: {...HOST, deviceName: '', hasComponent: (name) => name === 'mws'},
        rci: {queue: queue as unknown as PluginRciManager['queue']},
        domain: {
          clients: {snapshot: fixtureClientsSnapshot()},
          mws: {snapshot: initialMwsSnapshot},
        },
      },
    });
    const publishMwsState = (): void => {
      fixture.mws?.setSnapshot({
        ...savedMwsSnapshot,
        extenders: savedMwsSnapshot.extenders.map((node, index) => {
          const isOfflineMember = offlineMember && index === 1;

          return {
            ...node,
            online: isOfflineMember ? false : node.online,
            link: isOfflineMember ? null : node.link,
            firmware: {...node.firmware, updateAvailable: updateAvailable && node.firmware.updateAvailable},
          };
        }),
      });
    };

    fixtures.push(fixture);

    const el = document.createElement('div');

    document.body.append(el);

    const instance = await createInstance(el, fixture.context);

    await vi.waitFor(() => {
      expect(el.textContent).toContain('2 / 3');
    });

    expect(el.querySelector('.mws-summary-card--compact')).toBeNull();
    expect(el.querySelector('.summary-value--warning')).not.toBeNull();
    expect(el.querySelector('.problem-line')).toBeNull();
    expect(el.querySelector('.node-summary-table')).toBeNull();

    const columnWidth = 80;
    const rowHeights = [{grid: 2, height: 50}, {grid: 3, height: 110}, {grid: 4, height: 170}];
    const locales = [
      {
        locale: 'en',
        catalog: enCatalog,
        nodes: 'Nodes online',
        clients: 'Clients',
        open: 'Open MWS',
        update: 'Firmware update available: 1',
      },
      {
        locale: 'ru',
        catalog: ruCatalog,
        nodes: 'Узлы в сети',
        clients: 'Клиенты',
        open: 'Открыть MWS',
        update: 'Доступно обновление прошивки: 1',
      },
    ];

    for (const locale of locales) {
      i18n.setLocale(locale.locale, locale.catalog);

      for (const row of rowHeights) {
        for (const columns of [2, 3, 4]) {
          const width = columns * columnWidth - 20;

          fixture.setTileSize({width, height: row.height, grid: {w: columns, h: row.grid}});
          await vi.waitFor(() => {
            expect(el.querySelectorAll('.summary-label')).toHaveLength(2);
            expect(el.querySelector('.mws-summary-card--compact') !== null).toBe(row.grid === 2);
          });

          const labels = el.querySelectorAll('.summary-label');

          expect(labels[0]?.textContent?.trim()).toBe(locale.nodes);
          expect(labels[0]?.getAttribute('title')).toBe(locale.nodes);
          expect(labels[1]?.textContent?.trim()).toBe(locale.clients);
          expect(labels[1]?.getAttribute('title')).toBe(locale.clients);
          expect(el.querySelector('mndw-button')?.textContent?.trim()).toBe(locale.open);
          expect(el.querySelector('.node-summary-table')).toBeNull();
          expect(el.querySelector('.summary-value--warning')).not.toBeNull();

          if (row.grid === 4) {
            expect(el.querySelector('.problem-line')?.textContent?.trim()).toBe(locale.update);
          } else {
            expect(el.querySelector('.problem-line')).toBeNull();
          }
        }
      }
    }

    i18n.setLocale('en', enCatalog);

    fixture.setTileSize({width: 220, height: 400, grid: {w: 3, h: 7}});
    await vi.waitFor(() => {
      expect(el.querySelector('.node-summary-table')).toBeNull();
    });

    fixture.setTileSize({width: 480, height: 343, grid: {w: 3, h: 6}});
    await vi.waitFor(() => {
      expect(el.querySelector('.node-summary-table')).toBeNull();
    });

    fixture.setTileSize({width: 480, height: 344, grid: {w: 3, h: 7}});
    await vi.waitFor(() => {
      expect(el.querySelectorAll('.node-summary-table tbody tr')).toHaveLength(3);
    });
    expect(el.querySelector('.node-summary-table tbody tr td')?.textContent?.trim()).toBe('Controller');

    const headings = Array.from(el.querySelectorAll('.node-summary-table thead th'));

    expect(headings.map((heading) => heading.classList.contains('node-summary-number'))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
    expect(el.querySelector('.problem-line')?.textContent?.trim()).toBe('Firmware update available: 1');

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
    expect(backendCall).not.toHaveBeenCalled();

    await openButton?.updateComplete;

    const nativeButton = openButton?.shadowRoot?.querySelector('button');

    expect(nativeButton?.tabIndex).toBe(0);
    expect(backendCall).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();

    updateAvailable = false;

    publishMwsState();

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(el.querySelector('.problem-line')).toBeNull();
    });
    expect(el.querySelector('.summary-value--warning')).not.toBeNull();

    offlineMember = false;

    publishMwsState();

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => {
      expect(el.textContent).toContain('All fine');
    });
    expect(el.querySelector('.summary-value--warning')).toBeNull();

    openButton?.click();
    expect(fixture.navigationCalls).toContainEqual({kind: 'plugin-page', plugin: 'mws-page'});

    instance.unmount();
    el.remove();
  });
});
