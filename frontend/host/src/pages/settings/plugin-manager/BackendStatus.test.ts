// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve as resolvePath} from 'node:path';
import {type MndwAccordionItem, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {decodeMgmtList} from '../../../runtime/mgmt-list-schema.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import type {MgmtClient, RuntimeLimits} from '../../../services/mgmt-client.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import BackendStatus from './BackendStatus.svelte';

const {context, setLocale} = createTestLocaleController();

const LIMITS = {
  maxConcurrentExecTotal: 8,
  maxConcurrentExecPerPlugin: 4,
  maxSupervisedServices: 8,
  currentExec: 0,
  reservedServices: 0,
  supportedServiceProtocols: [1],
  maxUploadBytes: 10 * 1024 * 1024,
  opkgTimeoutMs: 180_000,
} as RuntimeLimits;

function plugin(overrides: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    type: 'widget',
    name: 'network-tools',
    version: '1.0.0',
    label: 'Network Tools',
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: {routes: {}},
    ...overrides,
  } as PluginListEntry;
}

interface StatusClient {
  getRuntime: ReturnType<typeof vi.fn>;
  listPlugins: ReturnType<typeof vi.fn>;
}

function clientWith(items: PluginListEntry[]): StatusClient & Pick<MgmtClient, 'getRuntime' | 'listPlugins'> {
  return {
    getRuntime: vi.fn().mockResolvedValue(LIMITS),
    listPlugins: vi.fn().mockResolvedValue(items),
  } as never;
}

function diagnosticsItem(target: HTMLElement): MndwAccordionItem {
  const item = target.querySelector<MndwAccordionItem>('.mndw-plugin-diagnostics mndw-accordion-item');

  if (item === null) {
    throw new Error('diagnostics accordion item is missing');
  }

  return item;
}

/** Mounts the block and waits until what the daemon told it is on the screen. */
async function mountStatus(client: StatusClient): Promise<{component: ReturnType<typeof mount>; target: HTMLElement}> {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(BackendStatus, {target, context, props: {client: client as never}});

  await vi.waitFor(() => expect(target.querySelector('.mndw-backend-status')).not.toBeNull());
  flushSync();

  return {component, target};
}

describe('BackendStatus', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('reads the limits and the plugins once, when it appears, and starts closed under a level-3 heading', async () => {
    const client = clientWith([plugin({runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0}})]);
    const {component, target} = await mountStatus(client);
    const item = diagnosticsItem(target);

    await item.updateComplete;

    expect(client.getRuntime).toHaveBeenCalledOnce();
    expect(client.listPlugins).toHaveBeenCalledOnce();
    expect(item.open).toBe(false);
    expect(item.headingLevel).toBe(3);

    void unmount(component);
  });

  it('says why the status is not there when the daemon does not answer', async () => {
    const client = clientWith([]);

    client.getRuntime.mockRejectedValue(new Error('no answer'));

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(BackendStatus, {target, context, props: {client: client as never}});

    await vi.waitFor(() =>
      expect(target.querySelector('.mndw-plugin-diagnostics__panel p')?.textContent).toContain('no answer')
    );
    expect(target.querySelector('.mndw-backend-status')).toBeNull();

    void unmount(component);
  });

  it('says why the plugins are not there when the limits were read but the list was not', async () => {
    const client = clientWith([]);

    client.listPlugins.mockRejectedValue(new Error('list refused'));

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(BackendStatus, {target, context, props: {client: client as never}});

    await vi.waitFor(() =>
      expect(target.querySelector('.mndw-plugin-diagnostics__panel p')?.textContent).toContain('list refused')
    );
    // The limits still show, but not as if no plugin had a backend.
    expect(target.querySelector('.mndw-backend-status')?.textContent).toContain('8');

    void unmount(component);
  });

  it('leaves out the plugins that are not approved or have no backend to report', async () => {
    const client = clientWith([
      plugin({name: 'waiting', label: 'Waiting', approval: 'pending',
        runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0}}),
      plugin({name: 'plain', label: 'Plain'}),
      plugin({name: 'backend', label: 'With backend',
        runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0}}),
    ]);
    const {component, target} = await mountStatus(client);
    const names = [...target.querySelectorAll('dl.mndw-backend-status dt')].map((term) => term.textContent?.trim());

    expect(names).toContain('With backend');
    expect(names).not.toContain('Waiting');
    expect(names).not.toContain('Plain');

    void unmount(component);
  });

  it('names what a host-incompatible plugin lacks instead of listing supported protocols', async () => {
    const listJson = JSON.parse(
      readFileSync(resolvePath(process.cwd(), 'src/runtime/fixtures/mgmt/list.json'), 'utf8'),
    ) as unknown;
    const eta = decodeMgmtList(listJson).find((item) => item.name === 'eta-hosted');

    expect(eta?.runtime?.missing).toHaveLength(2);

    const {component, target} = await mountStatus(clientWith([eta as PluginListEntry]));
    const diagnostics = diagnosticsItem(target);

    await diagnostics.updateComplete;

    const lines = [...target.querySelectorAll('.mndw-backend-status__line')].map((line) =>
      line.textContent?.replace(/\s+/g, ' ').trim()
    );

    expect(diagnostics.open).toBe(false);
    expect(diagnostics.headingLevel).toBe(3);
    expect(diagnostics.shadowRoot?.querySelector('[part="heading"]')?.getAttribute('aria-level')).toBe('3');
    expect(diagnostics.querySelector('[slot="title"]')?.textContent).toBe('Plugin backend status');
    expect(lines).toContain(
      'incompatible: needs service dns 1, this mndw does not provide it; '
        + 'needs service process 2, this mndw has 1',
    );
    expect(target.textContent).not.toContain('supported protocols:');

    try {
      await setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-backend-status')?.textContent).toContain(
        'нужна служба dns 1, в этой версии mndw такой службы нет',
      );
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows the Russian backend status block as a name/value list with labels and no English', async () => {
    const client = clientWith([
      plugin({
        name: 'net-tools',
        label: 'Сетевые инструменты',
        runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0, requiredProtocol: 1},
      }),
      plugin({
        name: 'dns-helper',
        label: 'Помощник DNS',
        runtime: {
          state: 'incompatible',
          restartCount: 1,
          consecutiveFailures: 1,
          compatible: false,
          missing: [{name: 'net', required: 2, supported: 1}],
          lastError: 'не удалось запустить',
        },
      }),
      plugin({name: 'no-backend', label: 'Без бэкенда'}),
    ]);

    client.getRuntime.mockResolvedValue({
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 2,
      maxSupervisedServices: 8,
      currentExec: 0,
      reservedServices: 1,
      supportedServiceProtocols: [1],
      maxUploadBytes: 10 * 1024 * 1024,
      opkgTimeoutMs: 180_000,
    } as RuntimeLimits);
    await setLocale('ru');

    const {component, target} = await mountStatus(client);

    try {
      await vi.waitFor(() => expect(target.querySelector('.mndw-backend-status dt')).not.toBeNull());

      const diagnostics = diagnosticsItem(target);
      const grid = target.querySelector('dl.mndw-backend-status') as HTMLElement;
      const rows = [...grid.querySelectorAll('dt')].map((term) => {
        const value = term.nextElementSibling as HTMLElement;

        return [
          term.textContent?.trim(),
          [...value.querySelectorAll('.mndw-backend-status__line')].map((line) => line.textContent?.trim()).join(' / ')
          || value.textContent?.trim(),
        ];
      });

      expect(diagnostics.querySelector('[slot="title"]')?.textContent).toBe('Статус бэкендов плагинов');
      expect(rows).toEqual([
        ['Разовые запуски (exec)', '0 из 8 одновременно, не больше 2 на плагин'],
        ['Постоянные процессы', '1 из 8'],
        ['Версии протокола', '1'],
        ['Сетевые инструменты', 'работает · протокол 1'],
        [
          'Помощник DNS',
          'несовместим: нужна служба net 2, есть 1 / Последняя ошибка: не удалось запустить',
        ],
      ]);
      expect(grid.querySelector('strong, b')).toBeNull();
      expect(grid.textContent).not.toContain('network-tools');
      expect(grid.textContent).not.toContain('dns-helper');
      expect(grid.textContent).not.toContain('Без бэкенда');
      // Only the term «exec», the product name, the service ids and the label's DNS stay Latin.
      expect(grid.textContent?.replace(/exec|mndw|net|dns/giu, '')).not.toMatch(/[a-z]{2,}/iu);
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows a stopped backend in the masculine in the Russian status block', async () => {
    await setLocale('ru');

    const {component, target} = await mountStatus(clientWith([
      plugin({
        name: 'net-tools',
        label: 'Сетевые инструменты',
        runtime: {state: 'unavailable', restartCount: 0, consecutiveFailures: 0},
      }),
    ]));

    try {
      const lines = [...target.querySelectorAll('.mndw-backend-status__line')].map((line) => line.textContent?.trim());

      expect(lines).toContain('остановлен');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows a missing core service like any other host service', async () => {
    const {component, target} = await mountStatus(clientWith([
      plugin({
        runtime: {
          state: 'incompatible',
          restartCount: 0,
          consecutiveFailures: 0,
          compatible: false,
          missing: [{name: 'core', required: 2, supported: 1}],
        },
      }),
    ]));
    const item = target.querySelector('.mndw-backend-status');

    expect(item?.textContent).toContain('needs service core 2, this mndw has 1');

    void unmount(component);
  });

  it('shows the last exit and last error in the diagnostics list', async () => {
    const {component, target} = await mountStatus(clientWith([
      plugin({
        runtime: {
          state: 'unavailable',
          reason: 'failed',
          restartCount: 2,
          consecutiveFailures: 5,
          lastExit: 'exit status 3',
          lastError: 'readiness request: dial failed',
        },
      }),
    ]));
    const lines = [...target.querySelectorAll('.mndw-backend-status__line')].map((line) =>
      line.textContent?.replace(/\s+/g, ' ').trim()
    );

    expect(lines).toContain('Last exit: exit status 3');
    expect(lines).toContain('Last error: readiness request: dial failed');

    void unmount(component);
  });

  it('keeps the supported protocols line for a plugin that lacks no host service', async () => {
    const {component, target} = await mountStatus(clientWith([
      plugin({
        runtime: {
          state: 'incompatible',
          restartCount: 0,
          consecutiveFailures: 0,
          requiredProtocol: 9,
          compatible: false,
          supportedProtocols: [1],
        },
      }),
    ]));

    expect(target.querySelector('.mndw-backend-status')?.textContent?.replace(/\s+/g, ' ')).toContain(
      'incompatible: needs protocol 9, supported: 1',
    );

    void unmount(component);
  });
});
