// @vitest-environment happy-dom
import {
  type MndwAccordion,
  type MndwAccordionItem,
  type MndwSegmented,
  type MndwStatusDot,
  defineMndwUi,
} from '@mndw/ui';
import type {PluginCapability} from '@mndw/sdk-internal';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, tick, unmount} from 'svelte';
import {SvelteMap} from 'svelte/reactivity';

vi.mock('@mndw/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/sdk')>();

  return {...actual, SDK_VERSION: '0.2.0'};
});

import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import type {PersistentSupport} from '../../../services/persistent-rci-session.service.js';
import * as pluginLoader from '../../../runtime/plugin-loader.js';
import {PLUGIN_LOAD_TIMEOUT_MS} from '../../../runtime/plugin-loader.js';
import {
  replacePluginLoadStates,
  setPluginLoadCatalog,
  setPluginLoadState,
} from '../../../runtime/plugin-load-state.svelte.js';
import {clearPluginVersionWarnings, setPluginVersionWarnings} from '../../../runtime/plugin-version-warnings.svelte.js';
import {type PluginCatalogCell, createPluginCatalogService} from '../../../services/plugin-catalog.service.js';
import InstalledPluginList from './InstalledPluginList.svelte';
import type {PluginRowState} from './reconcile.js';
import type {UpdateAllPlan} from './update-all.js';
import {withPendingUpdate} from '../../../testing/plugin-update.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {hintOf, isHiddenFromAssistiveTech} from '../../../testing/tooltip-hint.js';

const {setLocale} = createTestLocaleController();

const emptyBackend = {routes: {}};

type RuntimeView = NonNullable<PluginListEntry['runtime']>;

function runtimeStatusForTest(state: RuntimeView['state'], extra: Partial<RuntimeView> = {}): RuntimeView {
  return {
    state,
    restartCount: 0,
    consecutiveFailures: 0,
    ...extra,
  };
}

function plugin(over: Partial<PluginListEntry> = {}): PluginListEntry {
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
    backend: emptyBackend,
    ...over,
  } as PluginListEntry;
}

const catalogService = createPluginCatalogService({fetchCatalog: () => Promise.resolve({})});

/** A loaded catalog cell for a plugin, as the loader leaves it once its name is available. */
function catalogCell(name: string, label: string, locale = 'en'): PluginCatalogCell {
  const cell = catalogService.createPluginCatalogCell(
    {
      name,
      revision: '1.0.0',
      baseUrl: `/user-plugins/${name}`,
      defaultLocale: 'en',
      locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
    },
    locale,
  );

  cell.commit({
    hostLocale: locale,
    resolvedCatalogLocale: locale,
    primaryCatalog: {'manifest.label': label},
    fallbackStatus: 'primary',
  });

  return cell;
}

/** A fresh catalog cell, as the loader creates it for a plugin that becomes runnable: no catalog yet. */
function emptyCatalogCell(name: string): PluginCatalogCell {
  return catalogService.createPluginCatalogCell(
    {
      name,
      revision: '1.0.0',
      baseUrl: `/user-plugins/${name}`,
      defaultLocale: 'en',
      locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
    },
    'en',
  );
}

/** A list entry with the translated names mndwd reads from its catalogs. */
function translated(over: Partial<PluginListEntry>, en: string, ru: string): PluginListEntry {
  return plugin({
    ...over,
    i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
    names: {en: {label: en}, ru: {label: ru}},
  });
}

function mountInstalledPluginList(props: Partial<{
  items: PluginListEntry[];
  confirmingName: string | null;
  deletePackagesByName: Record<string, string[]>;
  rowStateFor: (name: string) => PluginRowState | undefined;
  capabilityVisible: boolean;
  capabilityAvailable: boolean;
  controllerSupport: PersistentSupport | undefined;
  onEnable: (name: string) => void;
  onDisable: (name: string) => void;
  onCapabilityChange: (name: string, capability: PluginCapability, enabled: boolean) => void;
  onRestart: (name: string) => void;
  onDelete: (
    name: string,
    deleteData: boolean,
    deletePackages: boolean,
    packages: string[],
    deleteHistory: boolean,
  ) => void;
  onRequestConfirm: (name: string) => void;
  onCancelConfirm: () => void;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
  onUpdate: (name: string, version: string) => Promise<{error?: string}>;
  installBusy: boolean;
  onUpdateAll: (plan: UpdateAllPlan) => Promise<void>;
  onRequestUpload: () => void;
}> = {}): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(
    InstalledPluginList,
    {
      target,
      props: {
        items: [plugin()],
        confirmingName: null,
        rowStateFor: () => undefined,
        capabilityVisible: false,
        capabilityAvailable: false,
        onEnable: vi.fn(),
        onDisable: vi.fn(),
        onCapabilityChange: vi.fn(),
        onRestart: vi.fn(),
        onDelete: vi.fn(),
        onRequestConfirm: vi.fn(),
        onCancelConfirm: vi.fn(),
        onRefresh: vi.fn(),
        onKeepNotice: vi.fn(),
        ...props,
      },
    },
  );

  flushSync();

  return {component, target};
}

/** A row's accordion trigger, once the item has rendered. */
async function triggerOf(row: Element | null | undefined): Promise<HTMLButtonElement | null> {
  const item = row as MndwAccordionItem | null | undefined;

  await item?.updateComplete;

  return item?.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]') ?? null;
}

/** Open the details of every row; the description, backend summary and capability switches live there. */
async function expandRows(target: HTMLElement): Promise<void> {
  for (const row of target.querySelectorAll<MndwAccordionItem>('[data-plugin]')) {
    if (!row.open) {
      (await triggerOf(row))?.click();
    }
  }

  flushSync();
}

/** Focus inside a shadow root shows on the document as the host: check both. */
async function triggerFocused(row: Element | null | undefined): Promise<boolean> {
  const trigger = await triggerOf(row);

  return trigger !== null && document.activeElement === row && row?.shadowRoot?.activeElement === trigger;
}

function search(target: HTMLElement, text: string): void {
  const input = target.querySelector<HTMLElement & {value: string}>('.mndw-installed__search');

  if (input === null) {
    throw new Error('search input is missing');
  }

  input.value = text;

  input.dispatchEvent(new Event('input', {bubbles: true}));
  flushSync();
}

function segmentFor(target: HTMLElement, state: string): HTMLElement | undefined {
  return Array.from(target.querySelectorAll<HTMLElement & {value: string}>('mndw-segment'))
    .find((segment) => segment.value === state);
}

function chooseState(target: HTMLElement, state: string): void {
  segmentFor(target, state)?.click();
  flushSync();
}

function shownLabels(target: HTMLElement): string[] {
  return Array.from(target.querySelectorAll('.mndw-installed__identity')).map((node) => node.textContent?.trim() ?? '');
}

function filterCounts(target: HTMLElement): Record<string, string> {
  const counts: Record<string, string> = {};

  for (const segment of target.querySelectorAll<HTMLElement & {value: string}>('mndw-segment')) {
    counts[segment.value] = segment.querySelector('.mndw-installed__filter-count')?.textContent?.trim() ?? '';
  }

  return counts;
}

function rowFor(target: HTMLElement, name: string): HTMLElement | null {
  return target.querySelector<HTMLElement>(`[data-plugin="${name}"]`);
}

function statusDotOf(target: HTMLElement, name: string): MndwStatusDot | null {
  return rowFor(target, name)?.querySelector<MndwStatusDot>('.mndw-installed__dot') ?? null;
}

function hasStatusDotState(target: HTMLElement, state: string): boolean {
  return Array.from(target.querySelectorAll<MndwStatusDot>('.mndw-installed__dot'))
    .some((dot) => dot.state === state);
}

const fleet = (): PluginListEntry[] => [
  plugin({name: 'zulu', label: 'Zulu', description: 'Last by label'}),
  plugin({name: 'alpha', label: 'Alpha', description: 'Pings hosts'}),
  plugin({name: 'bravo', label: 'Bravo', enabled: false}),
  plugin({name: 'charlie', label: 'Charlie'}),
];

describe('InstalledPluginList', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    clearPluginVersionWarnings();
    replacePluginLoadStates([]);
    vi.restoreAllMocks();

    document.body.innerHTML = '';
  });

  it('shows a shared empty state whose action asks for the upload block', async () => {
    const onRequestUpload = vi.fn();
    const {component, target} = mountInstalledPluginList({items: [], onRequestUpload});

    expect(target.textContent).toContain('Installed plugins');

    const emptyState = target.querySelector('mndw-empty-state');

    expect(emptyState).not.toBeNull();
    await emptyState?.updateComplete;
    expect(emptyState?.shadowRoot?.querySelector('[part="text"]')?.textContent)
      .toContain('Upload a plugin to add it to this router.');
    expect(emptyState?.shadowRoot?.querySelector('h4[part="title"]')).not.toBeNull();

    const action = emptyState?.querySelector<HTMLElement>('mndw-button');

    expect(action?.textContent).toContain('Upload plugin ZIP');

    action?.click();

    expect(onRequestUpload).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('updates installed-plugin labels after a locale commit', async () => {
    const {component, target} = mountInstalledPluginList();

    try {
      const toggle = (): string | null | undefined => hintOf(target.querySelector('.mndw-installed__toggle'));

      await expandRows(target);

      expect(target.textContent).toContain('Installed plugins');
      expect(toggle()).toBe('Disable');
      expect(target.querySelector('.mndw-installed__delete')?.textContent).toContain('Delete');

      await setLocale('ru');
      flushSync();

      expect(target.textContent).toContain('Установленные плагины');
      expect(toggle()).toBe('Отключить');
      expect(target.querySelector('.mndw-installed__delete')?.textContent).toContain('Удалить');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows the plugin label without repeating its id under the installed identity', () => {
    const {component, target} = mountInstalledPluginList();
    const identity = target.querySelector('.mndw-installed__identity');

    expect(identity?.textContent?.trim()).toBe('Network Tools');
    expect(identity?.textContent).not.toContain('network-tools');

    void unmount(component);
  });

  it('disables an enabled user plugin', () => {
    const onDisable = vi.fn();
    const {component, target} = mountInstalledPluginList({onDisable});

    expect(target.textContent).toContain('Network Tools');
    expect(target.textContent).toContain('1.0.0');
    expect(target.textContent).toContain('Widget');
    expect(target.textContent).not.toContain('Source:');

    target.querySelector<HTMLElement>('.mndw-installed__toggle')?.click();

    expect(onDisable).toHaveBeenCalledWith('network-tools');

    void unmount(component);
  });

  it('deletes only after parent supplies matching confirmation state', () => {
    const onDelete = vi.fn();
    const onCancelConfirm = vi.fn();
    const {component, target} = mountInstalledPluginList({
      confirmingName: 'network-tools',
      onDelete,
      onCancelConfirm,
    });

    expect(target.querySelector('.mndw-installed__confirm')).not.toBeNull();

    const cancel = target.querySelector<HTMLElement & {variant: string}>('.mndw-installed__cancel');

    // One row inside the confirmation, Cancel first and secondary, as in the overlay's own confirmation.
    expect(cancel?.parentElement?.classList.contains('mndw-installed__confirmation-actions')).toBe(true);
    expect(cancel?.parentElement?.parentElement?.classList.contains('mndw-installed__confirmation')).toBe(true);
    expect([...(cancel?.parentElement?.children ?? [])].map((button) => button.classList[0])).toEqual([
      'mndw-installed__cancel',
      'mndw-installed__confirm',
    ]);
    expect(cancel?.variant).toBe('secondary');

    target.querySelector<HTMLButtonElement>('.mndw-installed__confirm')?.click();
    expect(onDelete).toHaveBeenCalledWith('network-tools', true, true, [], true);

    target.querySelector<HTMLButtonElement>('.mndw-installed__cancel')?.click();
    expect(onCancelConfirm).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('offers to delete the recorded history only for a plugin that declares history, checked at first', () => {
    const withHistory = mountInstalledPluginList({
      items: [plugin({review: {kind: 'service', historySeries: 2}})],
      confirmingName: 'network-tools',
    });
    const box = withHistory.target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-history');

    expect(box?.textContent?.trim()).toBe('Delete the history this plugin recorded');
    expect(box?.checked).toBe(true);

    void unmount(withHistory.component);

    const without = mountInstalledPluginList({confirmingName: 'network-tools'});

    expect(without.target.querySelector('.mndw-installed__delete-history')).toBeNull();

    void unmount(without.component);
  });

  it('sends the history choice with the delete', () => {
    const onDelete = vi.fn();
    const {component, target} = mountInstalledPluginList({
      items: [plugin({review: {kind: 'service', historySeries: 1}})],
      confirmingName: 'network-tools',
      onDelete,
    });

    target.querySelector<HTMLElement>('.mndw-installed__delete-history')?.click();
    flushSync();
    target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

    expect(onDelete).toHaveBeenCalledWith('network-tools', true, true, [], false);

    void unmount(component);
  });

  it('retains toggle while parent supplies matching confirmation state', () => {
    const {component, target} = mountInstalledPluginList({confirmingName: 'network-tools'});

    expect(target.querySelector('.mndw-installed__toggle')).not.toBeNull();

    void unmount(component);
  });

  it('disables cancellation while an action is busy', () => {
    const {component, target} = mountInstalledPluginList({
      rowStateFor: (name) =>
        name === 'network-tools'
          ? {state: 'working', message: ''}
          : undefined,
      confirmingName: 'network-tools',
    });

    expect(target.querySelector<HTMLButtonElement>('.mndw-installed__cancel')?.disabled).toBe(true);

    void unmount(component);
  });

  it('renders builtin plugin badge with enablement control and no delete control', async () => {
    const onDisable = vi.fn();
    const {component, target} = mountInstalledPluginList({
      items: [plugin({source: 'builtin'})],
      onDisable,
    });

    await expandRows(target);

    expect(target.querySelector('.mndw-installed__source')?.textContent).toContain('Built-in');
    expect(hintOf(target.querySelector('.mndw-installed__toggle'))).toBe('Disable');
    expect(target.querySelector('.mndw-installed__delete')).toBeNull();

    target.querySelector<HTMLElement>('.mndw-installed__toggle')?.click();
    expect(onDisable).toHaveBeenCalledWith('network-tools');

    void unmount(component);
  });

  it('hides capability switch when capability is hidden or capability is undeclared', async () => {
    const hidden = mountInstalledPluginList({
      capabilityVisible: false,
      items: [plugin({capabilities: ['persistent-rci-session:write']})],
    });

    await expandRows(hidden.target);
    expect(hidden.target.querySelector('.mndw-installed__capability-switch')).toBeNull();
    void unmount(hidden.component);

    const undeclared = mountInstalledPluginList({capabilityVisible: true});

    await expandRows(undeclared.target);
    expect(undeclared.target.querySelector('.mndw-installed__capability-switch')).toBeNull();
    void unmount(undeclared.component);
  });

  it('renders an off capability switch and reports an optimistic enable', async () => {
    const onCapabilityChange = vi.fn();
    const {component, target} = mountInstalledPluginList({
      capabilityVisible: true,
      capabilityAvailable: true,
      onCapabilityChange,
      items: [plugin({capabilities: ['persistent-rci-session:write']})],
    });

    await expandRows(target);

    const control = target.querySelector<HTMLElement & {checked: boolean; disabled: boolean}>(
      '.mndw-installed__capability-switch mndw-switch',
    );

    expect(control?.checked).toBe(false);
    expect(control?.disabled).toBe(false);
    control?.click();
    expect(onCapabilityChange).toHaveBeenCalledWith('network-tools', 'persistent-rci-session:write', true);

    void unmount(component);
  });

  it('disables only off capability switches when controller capability is unavailable', async () => {
    const off = mountInstalledPluginList({
      capabilityVisible: true,
      capabilityAvailable: false,
      items: [plugin({capabilities: ['persistent-rci-session:write']})],
    });

    await expandRows(off.target);

    const offControl = off.target.querySelector<HTMLElement & {disabled: boolean}>(
      '.mndw-installed__capability-switch mndw-switch',
    );

    expect(offControl?.disabled).toBe(true);
    void unmount(off.component);

    const checked = mountInstalledPluginList({
      capabilityVisible: true,
      capabilityAvailable: false,
      items: [
        plugin({capabilities: ['persistent-rci-session:write'],
          capabilityGrants: {'persistent-rci-session:write': true}}),
      ],
    });

    await expandRows(checked.target);

    const checkedControl = checked.target.querySelector<HTMLElement & {disabled: boolean}>(
      '.mndw-installed__capability-switch mndw-switch',
    );

    expect(checkedControl?.disabled).toBe(false);
    void unmount(checked.component);
  });

  it('renders capability and enablement controls for builtins without delete control', async () => {
    const {component, target} = mountInstalledPluginList({
      capabilityVisible: true,
      capabilityAvailable: true,
      items: [plugin({source: 'builtin', capabilities: ['persistent-rci-session:write']})],
    });

    await expandRows(target);

    expect(target.querySelector('.mndw-installed__capability-switch')).not.toBeNull();
    expect(target.querySelector('.mndw-installed__toggle')).not.toBeNull();
    expect(target.querySelector('.mndw-installed__delete')).toBeNull();

    void unmount(component);
  });

  it('disables capability switch while another action is busy', async () => {
    const {component, target} = mountInstalledPluginList({
      capabilityVisible: true,
      capabilityAvailable: true,
      rowStateFor: (name) =>
        name === 'network-tools'
          ? {state: 'working', message: ''}
          : undefined,
      items: [plugin({capabilities: ['persistent-rci-session:write']})],
    });

    await expandRows(target);

    const control = target.querySelector<HTMLElement & {disabled: boolean}>(
      '.mndw-installed__capability-switch mndw-switch',
    );

    expect(control?.disabled).toBe(true);

    void unmount(component);
  });

  it('summarizes backend capabilities', async () => {
    const {component, target} = mountInstalledPluginList({
      items: [plugin({
        backend: {
          routes: {
            status: {transport: 'http', method: 'GET', path: 'status'},
            events: {transport: 'websocket', path: 'events'},
          },
        },
      })],
    });

    await expandRows(target);

    expect(target.textContent).toContain('1 endpoint');
    expect(target.textContent).toContain('1 websocket');

    void unmount(component);
  });

  it.each([
    {locale: 'en', count: 1, expectedEndpoint: '1 endpoint', expectedWebsocket: '1 websocket'},
    {locale: 'en', count: 2, expectedEndpoint: '2 endpoints', expectedWebsocket: '2 websockets'},
    {locale: 'ru', count: 1, expectedEndpoint: '1 конечная точка', expectedWebsocket: '1 веб-сокет'},
    {locale: 'ru', count: 2, expectedEndpoint: '2 конечные точки', expectedWebsocket: '2 веб-сокета'},
    {locale: 'ru', count: 5, expectedEndpoint: '5 конечных точек', expectedWebsocket: '5 веб-сокетов'},
    {locale: 'ru', count: 21, expectedEndpoint: '21 конечная точка', expectedWebsocket: '21 веб-сокет'},
  ])('formats $locale backend counts for $count routes', async ({
    locale,
    count,
    expectedEndpoint,
    expectedWebsocket,
  }) => {
    await setLocale(locale);

    const routes: Record<string, {transport: 'http' | 'websocket'; path: string}> = {};

    for (let index = 0; index < count; index += 1) {
      routes[`http-${index}`] = {transport: 'http', path: `http-${index}`};
      routes[`websocket-${index}`] = {transport: 'websocket', path: `websocket-${index}`};
    }

    const {component, target} = mountInstalledPluginList({
      items: [plugin({backend: {routes}})],
    });

    try {
      await expandRows(target);

      expect(target.textContent).toContain(expectedEndpoint);
      expect(target.textContent).toContain(expectedWebsocket);
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it.each([
    {locale: 'en', type: 'widget', expected: 'Widget'},
    {locale: 'ru', type: 'widget', expected: 'Виджет'},
    {locale: 'en', type: 'page', expected: 'Page'},
    {locale: 'ru', type: 'page', expected: 'Страница'},
  ])('translates $type plugin type in $locale', async ({locale, type, expected}) => {
    await setLocale(locale);

    const {component, target} = mountInstalledPluginList({
      items: [plugin({type} as Partial<PluginListEntry>)],
    });

    try {
      expect(target.textContent).toContain(expected);
      expect(target.textContent).not.toContain('Type:');
      expect(target.textContent).not.toContain('Source:');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows a source badge for built-in, uploaded and repository plugins', async () => {
    await setLocale('en');

    const builtin = mountInstalledPluginList({
      items: [plugin({source: 'builtin'})],
    });

    expect(builtin.target.querySelectorAll('.mndw-installed__source')).toHaveLength(1);
    expect(builtin.target.textContent).not.toContain('Source:');
    void unmount(builtin.component);

    const uploaded = mountInstalledPluginList({
      items: [plugin({source: 'upload'})],
    });

    expect(uploaded.target.querySelector('.mndw-installed__source')?.textContent).toContain('Uploaded');
    expect(uploaded.target.textContent).not.toContain('Source:');
    void unmount(uploaded.component);

    const fromRepository = mountInstalledPluginList({
      items: [plugin({source: 'registry'})],
    });

    expect(fromRepository.target.querySelector('.mndw-installed__source')?.textContent).toContain('From repository');
    await unmount(fromRepository.component);
    await setLocale('en');
  });

  it('renders a persistent version mismatch badge on the matching plugin row', () => {
    setPluginVersionWarnings('network-tools', [{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}]);

    const {component, target} = mountInstalledPluginList();

    expect(target.querySelector('.mndw-installed__version-badge')?.textContent).toContain('Version mismatch');
    expect(target.querySelector('.mndw-installed__version-warning')?.textContent).toContain('rxjs @6');

    void unmount(component);
  });

  it('words a version mismatch warning in the active language, with no English left in Russian', async () => {
    setPluginVersionWarnings(
      'network-tools',
      [
        {name: 'rxjs', pluginLevel: '6', hostLevel: '7'},
        {name: '@mndw/sdk', pluginLevel: '0.1', hostLevel: '0.2'},
      ],
    );

    const {component, target} = mountInstalledPluginList();
    const warning = (): string => target.querySelector('.mndw-installed__version-warning')?.textContent?.trim() ?? '';

    expect(warning()).toBe(
      'Built for rxjs @6 (this dashboard provides @7); @mndw/sdk @0.1 (this dashboard provides @0.2). '
        + 'The plugin still loads, but may not work.',
    );

    try {
      await setLocale('ru');
      flushSync();

      expect(warning()).toBe(
        'Собрано для версий rxjs @6 (эта версия mndw предоставляет @7); '
          + '@mndw/sdk @0.1 (эта версия mndw предоставляет @0.2). Плагин всё ещё загружается, но может не работать.',
      );
      expect(warning().replace(/[\u0400-\u04FF]+/g, '')).not.toMatch(/\b(host|built|provides|plugin)\b/i);
    } finally {
      await setLocale('en');
      void unmount(component);
    }
  });

  it('shows a localized SDK-major badge and visible warning for an installed plugin with an older SDK major', async () => {
    const {component, target} = mountInstalledPluginList({
      items: [plugin({lock: {sdkVersion: '0.1.6', sharedDependencies: {}}})],
    });
    const badge = target.querySelector<HTMLElement>('.mndw-installed__version-badge');
    const warning = target.querySelector<HTMLElement>('.mndw-installed__version-warning');

    try {
      expect(badge?.textContent?.trim()).toBe('Built for another SDK version');
      expect(warning?.textContent?.trim())
        .toBe('Built for @mndw/sdk 0.1.6; this dashboard provides 0.2.0. The plugin may not work.');
      expect(badge?.getAttribute('role')).toBeNull();
      expect(badge?.getAttribute('aria-label')).toBeNull();
      expect(badge?.getAttribute('title')).toBeNull();
      expect(warning?.getAttribute('role')).toBeNull();
      expect(warning?.getAttribute('aria-label')).toBeNull();
      expect(warning?.getAttribute('title')).toBeNull();

      await setLocale('ru');
      flushSync();

      expect(badge?.textContent?.trim()).toBe('Собран для другой версии SDK');
      expect(warning?.textContent?.trim())
        .toBe('Собрано для @mndw/sdk 0.1.6; эта версия mndw предоставляет 0.2.0. Плагин может не работать.');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('does not show an SDK-major badge for a matching SDK version or a missing lock', () => {
    const matching = mountInstalledPluginList({
      items: [plugin({lock: {sdkVersion: '0.2.0', sharedDependencies: {}}})],
    });

    expect(matching.target.querySelector('.mndw-installed__version-badge')).toBeNull();
    expect(matching.target.querySelector('.mndw-installed__version-warning')).toBeNull();
    void unmount(matching.component);

    const missing = mountInstalledPluginList();

    expect(missing.target.querySelector('.mndw-installed__version-badge')).toBeNull();
    expect(missing.target.querySelector('.mndw-installed__version-warning')).toBeNull();
    void unmount(missing.component);
  });

  it.each(
    [
      ['timeout', `Did not load within ${PLUGIN_LOAD_TIMEOUT_MS / 1_000} seconds`],
      ['error', 'The plugin file did not load or contains an error'],
      ['blocked', 'This plugin runs code that mndw blocks for security. Update the plugin or contact its author.'],
    ] as const,
  )('shows failed-load marker and reason for %s failures', (failureKind, reason) => {
    const entry = plugin();

    replacePluginLoadStates([entry]);
    setPluginLoadState(entry.name, 'failed', failureKind);

    const {component, target} = mountInstalledPluginList({items: [entry]});

    expect(target.querySelector('.mndw-installed__load-failed-badge')?.textContent ?? '')
      .toContain('Failed to load');
    expect(target.querySelector('.mndw-installed__load-failed-reason')?.textContent ?? '')
      .toContain(reason);
    expect(target.querySelector('.mndw-installed__load-retry')?.textContent ?? '')
      .toContain('Retry');

    void unmount(component);
  });

  it('does not show failed-load marker for loaded, disabled, or pending plugins', () => {
    const loadedEntry = plugin();

    replacePluginLoadStates([loadedEntry]);
    setPluginLoadState(loadedEntry.name, 'loaded');

    const loaded = mountInstalledPluginList({items: [loadedEntry]});

    expect(loaded.target.querySelector('.mndw-installed__load-failed-badge')).toBeNull();
    void unmount(loaded.component);

    const disabledEntry = plugin({enabled: false});

    replacePluginLoadStates([plugin()]);
    setPluginLoadState(disabledEntry.name, 'failed', 'error');

    const disabled = mountInstalledPluginList({items: [disabledEntry]});

    expect(disabled.target.querySelector('.mndw-installed__load-failed-badge')).toBeNull();
    void unmount(disabled.component);

    const pendingEntry = plugin({approval: 'pending'});

    replacePluginLoadStates([plugin()]);
    setPluginLoadState(pendingEntry.name, 'failed', 'error');

    const pending = mountInstalledPluginList({items: [pendingEntry]});

    expect(pending.target.querySelector('.mndw-installed__load-failed-badge')).toBeNull();
    void unmount(pending.component);
  });

  it('keeps retry busy while in flight and removes marker after a successful retry', async () => {
    const entry = plugin();
    let resolveRetry: ((loaded: boolean) => void) | undefined;
    const retryPromise = new Promise<boolean>((resolve) => {
      resolveRetry = resolve;
    });
    const retry = vi.spyOn(pluginLoader, 'retryPluginLoad').mockReturnValue(retryPromise);

    replacePluginLoadStates([entry]);
    setPluginLoadState(entry.name, 'failed', 'error');

    const {component, target} = mountInstalledPluginList({items: [entry]});
    const button = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__load-retry');

    expect(button).not.toBeNull();
    button?.click();
    flushSync();

    expect(retry).toHaveBeenCalledWith(entry.name);
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-busy')).toBe('true');

    setPluginLoadState(entry.name, 'loaded');
    resolveRetry?.(true);

    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-installed__load-failed-badge')).toBeNull();
      expect(target.querySelector('.mndw-installed__load-failed-reason')).toBeNull();
      expect(target.querySelector('.mndw-installed__load-retry')).toBeNull();
    });

    await unmount(component);
  });

  it('keeps failed-load marker after retry fails', async () => {
    const entry = plugin();
    const retry = vi.spyOn(pluginLoader, 'retryPluginLoad').mockResolvedValue(false);

    replacePluginLoadStates([entry]);
    setPluginLoadState(entry.name, 'failed', 'error');

    const {component, target} = mountInstalledPluginList({items: [entry]});
    const button = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__load-retry');

    expect(button).not.toBeNull();
    button?.click();

    expect(retry).toHaveBeenCalledWith(entry.name);
    await vi.waitFor(() => expect(button?.disabled).toBe(false));
    expect(target.querySelector('.mndw-installed__load-failed-badge')).not.toBeNull();
    expect(target.querySelector('.mndw-installed__load-failed-reason')).not.toBeNull();

    await unmount(component);
  });

  it('keeps the feminine backend state after the Russian row label', async () => {
    await setLocale('ru');

    const {component, target} = mountInstalledPluginList({
      items: [plugin({runtime: {state: 'unavailable', restartCount: 0, consecutiveFailures: 0}})],
    });

    try {
      await expandRows(target);

      expect(target.querySelector('.mndw-installed__runtime')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'Серверная часть: Остановлена',
      );
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows short runtime state without protocol details, with a long error shown whole', async () => {
    const {component, target} = mountInstalledPluginList({
      items: [plugin({
        runtime: {
          state: 'incompatible',
          restartCount: 0,
          consecutiveFailures: 0,
          requiredProtocol: 2,
          compatible: false,
          supportedProtocols: [1],
          lastError: 'x'.repeat(300),
        },
      })],
    });

    await expandRows(target);

    expect(target.textContent).toContain('Incompatible');
    expect(target.textContent).not.toContain('Protocol 2');
    expect(target.textContent).not.toContain('incompatible');
    expect(target.textContent).not.toContain('Supported service protocols: 1');
    expect(target.textContent).toContain(`Last error: ${'x'.repeat(300)}`);
    expect(target.textContent).not.toContain('…');

    void unmount(component);
  });
  describe('compact rows', () => {
    it('renders a healthy plugin as one closed accordion item with state, label, version, tags and switch', async () => {
      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({description: 'Hidden until expanded',
            runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0}}),
        ],
      });
      const row = rowFor(target, 'network-tools');
      const title = row?.querySelector('[slot="title"]');
      const dot = statusDotOf(target, 'network-tools');

      await dot?.updateComplete;

      expect(row?.localName).toBe('mndw-accordion-item');
      expect(dot?.state).toBe('success');
      expect(dot?.getAttribute('aria-hidden')).toBe('true');
      expect(title?.querySelector('.mndw-installed__identity')?.textContent?.trim()).toBe('Network Tools');
      expect(title?.querySelector('.mndw-installed__version')?.textContent?.trim()).toBe('v1.0.0');
      expect(title?.querySelector('.mndw-installed__version')?.hasAttribute('title')).toBe(false);
      expect(title?.querySelector('.mndw-installed__type')?.textContent).toContain('Widget');
      expect(title?.querySelector('.mndw-installed__source')?.textContent).toContain('Uploaded');
      expect(title?.textContent).not.toContain('Running');
      expect(row?.querySelector('[slot="status"] .mndw-installed__status')?.textContent).toContain('Running');
      expect(row?.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__toggle')?.checked).toBe(true);
      expect((await triggerOf(row))?.getAttribute('aria-expanded')).toBe('false');
      expect(row?.querySelector('.mndw-installed__details')).toBeNull();
      expect(row?.textContent).not.toContain('Hidden until expanded');

      void unmount(component);
    });

    // The switches form one column only if every header holds the same controls.
    it('puts only the enable switch in the header of builtin and uploaded rows alike', () => {
      const runtime = {state: 'ready', restartCount: 0, consecutiveFailures: 0} as const;
      const {component, target} = mountInstalledPluginList({
        items: [plugin({name: 'mine', runtime}), plugin({name: 'core', source: 'builtin', runtime})],
      });

      for (const name of ['mine', 'core']) {
        const actions = Array.from(rowFor(target, name)?.querySelectorAll(':scope > [slot="actions"]') ?? []);

        expect(actions).toHaveLength(1);
        expect(actions[0]?.localName).toBe('mndw-tooltip');
        expect(actions[0]?.querySelector(':scope > .mndw-installed__toggle')).not.toBeNull();
        expect(isHiddenFromAssistiveTech(actions[0]?.querySelector('.mndw-installed__toggle'))).toBe(false);
      }

      void unmount(component);
    });

    it('shows the failed and disabled state dots', () => {
      const failing = plugin({name: 'broken', label: 'Broken'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('broken', 'failed', 'error');

      const {component, target} = mountInstalledPluginList({items: [failing, plugin({name: 'off', enabled: false})]});

      expect(statusDotOf(target, 'broken')?.state).toBe('danger');
      expect(rowFor(target, 'broken')?.querySelector('.mndw-installed__status')?.textContent)
        .toContain('Error: The plugin file did not load or contains an error');
      expect(rowFor(target, 'off')?.querySelector('.mndw-installed__status')?.textContent).toContain('Disabled');
      expect(rowFor(target, 'off')?.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__toggle')?.checked)
        .toBe(false);

      void unmount(component);
    });

    it('enables a disabled plugin at once from its switch, without a confirmation', () => {
      const onEnable = vi.fn();
      const onRequestConfirm = vi.fn();
      const {component, target} = mountInstalledPluginList({
        items: [plugin({enabled: false})],
        onEnable,
        onRequestConfirm,
      });

      target.querySelector<HTMLElement>('.mndw-installed__toggle')?.click();

      expect(onEnable).toHaveBeenCalledWith('network-tools');
      expect(onRequestConfirm).not.toHaveBeenCalled();
      expect(target.querySelector('.mndw-installed__confirmation')).toBeNull();

      void unmount(component);
    });

    it('names the switch after the plugin and disables it while the row is busy', () => {
      const {component, target} = mountInstalledPluginList({
        rowStateFor: () => ({state: 'working', message: ''}),
      });
      const toggle = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle');

      expect(toggle?.getAttribute('aria-label')).toBe('Network Tools');
      expect(toggle?.disabled).toBe(true);

      void unmount(component);
    });

    it('leaves the switch on the real state through a failed change, without ever flipping it', () => {
      const rows = new SvelteMap<string, PluginRowState>();
      const onDisable = vi.fn();
      const changes = vi.fn();
      const {component, target} = mountInstalledPluginList({onDisable, rowStateFor: (name) => rows.get(name)});
      const toggle = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__toggle');

      toggle?.addEventListener('change', changes);
      toggle?.click();

      // The click only requests the change: the switch has not moved, not even for a moment.
      expect(onDisable).toHaveBeenCalledWith('network-tools');
      expect(toggle?.checked).toBe(true);

      rows.set('network-tools', {state: 'working', message: ''});
      flushSync();
      expect(toggle?.checked).toBe(true);

      rows.set('network-tools', {state: 'error', message: 'Disable failed'});
      flushSync();

      expect(toggle?.checked).toBe(true);
      expect(changes).not.toHaveBeenCalled();

      void unmount(component);
    });
  });

  describe('expanding a row', () => {
    it('opens and closes the details from the row trigger', async () => {
      const {component, target} = mountInstalledPluginList({items: [plugin({description: 'Pings hosts'})]});
      const row = rowFor(target, 'network-tools') as MndwAccordionItem | null;
      const trigger = await triggerOf(row);

      trigger?.click();
      flushSync();
      await row?.updateComplete;

      const details = target.querySelector('.mndw-installed__details');

      expect(row?.open).toBe(true);
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      expect(details?.textContent).toContain('Pings hosts');
      expect(details?.querySelector('.mndw-installed__delete')).not.toBeNull();

      trigger?.click();
      flushSync();
      await row?.updateComplete;

      expect(row?.open).toBe(false);
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(target.querySelector('.mndw-installed__details')).toBeNull();

      void unmount(component);
    });

    it('shows the plugin id in the details only while the row is open', async () => {
      const {component, target} = mountInstalledPluginList({items: [plugin({name: 'traceroute-widget-nim'})]});
      const row = rowFor(target, 'traceroute-widget-nim') as MndwAccordionItem | null;
      const trigger = await triggerOf(row);

      expect(target.querySelector('.mndw-installed__id')).toBeNull();

      trigger?.click();
      flushSync();
      await row?.updateComplete;

      expect(
        target.querySelector('.mndw-installed__details .mndw-installed__id')?.textContent?.replace(/\s+/g, ' ').trim(),
      )
        .toBe('Plugin ID: traceroute-widget-nim');

      void unmount(component);
    });

    it('keeps several rows open at once', async () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      const alpha = rowFor(target, 'alpha') as MndwAccordionItem | null;
      const zulu = rowFor(target, 'zulu') as MndwAccordionItem | null;

      (await triggerOf(alpha))?.click();
      (await triggerOf(zulu))?.click();
      flushSync();
      // A single-mode accordion would close Alpha from Zulu's update, without a toggle event the list could see: the
      // items' own state is what shows it, once both have updated.
      await zulu?.updateComplete;
      await alpha?.updateComplete;

      expect(alpha?.open).toBe(true);
      expect(zulu?.open).toBe(true);
      expect((await triggerOf(alpha))?.getAttribute('aria-expanded')).toBe('true');
      expect((await triggerOf(zulu))?.getAttribute('aria-expanded')).toBe('true');

      void unmount(component);
    });

    it('requests the existing delete confirmation from the visible Delete button', async () => {
      const onRequestConfirm = vi.fn();
      const {component, target} = mountInstalledPluginList({onRequestConfirm});

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();

      expect(onRequestConfirm).toHaveBeenCalledWith('network-tools');

      void unmount(component);
    });

    it.each(['ready', 'starting', 'unavailable'] as const)(
      'shows the restart action for a service backend in %s state',
      async (state) => {
        const onRestart = vi.fn();
        const running = mountInstalledPluginList({
          items: [plugin({review: {kind: 'service'}, runtime: {state, restartCount: 0, consecutiveFailures: 0}})],
          onRestart,
        });

        await expandRows(running.target);
        running.target.querySelector<HTMLElement>('.mndw-installed__restart')?.click();
        expect(onRestart).toHaveBeenCalledWith('network-tools');
        void unmount(running.component);
      },
    );

    it.each(['blocked', 'maintenance', 'incompatible'] as const)(
      'does not show the restart action for a service backend in %s state',
      async (state) => {
        const {component, target} = mountInstalledPluginList({
          items: [plugin({review: {kind: 'service'}, runtime: {state, restartCount: 0, consecutiveFailures: 0}})],
        });

        await expandRows(target);
        expect(target.querySelector('.mndw-installed__restart')).toBeNull();
        void unmount(component);
      },
    );

    it('does not show the restart action for an exec backend', async () => {
      const {component, target} = mountInstalledPluginList({
        items: [plugin({review: {kind: 'exec'}, runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0}})],
      });

      await expandRows(target);
      expect(target.querySelector('.mndw-installed__restart')).toBeNull();
      void unmount(component);
    });

    it('shows the delete-data hint for service backends and only when the data box decides it', () => {
      const notRunningText =
        'The plugin is not running, so it cannot undo its device settings. If it changed any, turn it on first, then '
        + 'delete it.';
      const keptDataText = 'The plugin will not undo its device settings.';
      const serviceCases = [
        {
          item: plugin({
            review: {kind: 'service'},
            runtime: {state: 'unavailable', reason: 'failed', restartCount: 1, consecutiveFailures: 1},
          }),
          checkedText: notRunningText,
          checkedWarning: true,
        },
        {
          item: plugin({review: {kind: 'service'}, runtime: runtimeStatusForTest('ready')}),
          checkedText: '',
          checkedWarning: false,
        },
      ];

      for (const serviceCase of serviceCases) {
        const {component, target} = mountInstalledPluginList({
          items: [serviceCase.item],
          confirmingName: serviceCase.item.name,
        });
        const confirmation = target.querySelector('.mndw-installed__confirmation');
        const deleteData = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-data');
        const hint = target.querySelector('.mndw-installed__delete-hint');

        expect(target.querySelector('.mndw-installed__delete-settings')?.textContent?.trim())
          .toBe('mndw does not undo device settings that the plugin changed.');
        expect(deleteData?.nextElementSibling).toBe(hint);
        expect(hint?.textContent?.trim()).toBe(serviceCase.checkedText);
        expect(hint?.classList.contains('mndw-installed__delete-backend-not-running')).toBe(
          serviceCase.checkedWarning,
        );
        expect(hint?.classList.contains('mndw-visually-hidden')).toBe(serviceCase.checkedText === '');
        expect(confirmation?.getAttribute('aria-describedby')).toContain(hint?.id ?? '');

        deleteData?.click();
        flushSync();

        expect(deleteData?.checked).toBe(false);
        expect(target.querySelector('.mndw-installed__delete-hint')).toBe(hint);
        expect(deleteData?.nextElementSibling).toBe(hint);
        expect(hint?.textContent?.trim()).toBe(keptDataText);
        expect(hint?.classList.contains('mndw-installed__delete-backend-not-running')).toBe(false);
        expect(hint?.classList.contains('mndw-visually-hidden')).toBe(false);

        deleteData?.click();
        flushSync();

        expect(deleteData?.checked).toBe(true);
        expect(target.querySelector('.mndw-installed__delete-hint')).toBe(hint);
        expect(deleteData?.nextElementSibling).toBe(hint);
        expect(hint?.textContent?.trim()).toBe(serviceCase.checkedText);
        expect(hint?.classList.contains('mndw-installed__delete-backend-not-running')).toBe(
          serviceCase.checkedWarning,
        );

        void unmount(component);
      }

      for (
        const item of [
          plugin({review: {kind: 'exec'}, runtime: runtimeStatusForTest('unavailable', {reason: 'failed'})}),
          plugin(),
        ]
      ) {
        const {component, target} = mountInstalledPluginList({items: [item], confirmingName: item.name});
        const deleteData = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-data');
        const confirmation = target.querySelector('.mndw-installed__confirmation');

        expect(target.querySelector('.mndw-installed__delete-settings')).not.toBeNull();
        expect(target.querySelector('.mndw-installed__delete-hint')).toBeNull();
        expect(confirmation?.getAttribute('aria-describedby')).not.toContain('mndw-installed-delete-hint-');

        deleteData?.click();
        flushSync();

        expect(deleteData?.checked).toBe(false);
        expect(target.querySelector('.mndw-installed__delete-hint')).toBeNull();

        void unmount(component);
      }
    });

    it('tells that the removal script runs only while the data box is checked, and says it in the hint region', () => {
      const scriptText = 'Before it is deleted, the plugin will run its own script to undo its device settings.';
      const kept = 'The plugin will not undo its device settings.';
      const exec = {kind: 'exec', removeCommand: 'backend/remove.sh'} as const;
      const service = {kind: 'service', removeCommand: 'backend/remove.sh'} as const;
      const notRunning = runtimeStatusForTest('unavailable', {reason: 'failed'});
      const cases = [
        {item: plugin({review: exec}), uncheckedText: kept},
        {item: plugin({review: service, runtime: runtimeStatusForTest('ready')}), uncheckedText: kept},
        {item: plugin({review: service, runtime: notRunning}), uncheckedText: kept},
        {item: plugin({review: service, enabled: false}), uncheckedText: kept},
      ];

      for (const {item, uncheckedText} of cases) {
        const {component, target} = mountInstalledPluginList({items: [item], confirmingName: item.name});
        const deleteData = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-data');
        const hint = target.querySelector('.mndw-installed__delete-hint');

        expect(hint?.textContent?.trim()).toBe(scriptText);
        expect(hint?.getAttribute('role')).toBe('status');
        expect(hint?.classList.contains('mndw-installed__delete-backend-not-running')).toBe(false);
        expect(target.querySelector('.mndw-installed__confirmation')?.getAttribute('aria-describedby'))
          .toContain(hint?.id ?? '');

        deleteData?.click();
        flushSync();

        expect(target.querySelector('.mndw-installed__delete-hint')).toBe(hint);
        expect(hint?.textContent?.trim()).toBe(uncheckedText);
        expect(hint?.classList.contains('mndw-visually-hidden')).toBe(uncheckedText === '');

        deleteData?.click();
        flushSync();

        expect(hint?.textContent?.trim()).toBe(scriptText);
        expect(hint?.classList.contains('mndw-visually-hidden')).toBe(false);

        void unmount(component);
      }
    });

    it('goes by the installed version for the removal script, not by the update that waits', () => {
      const scriptText = 'Before it is deleted, the plugin will run its own script to undo its device settings.';
      const withScript = {kind: 'exec', removeCommand: 'backend/remove.sh'} as const;
      const withoutScript = {kind: 'exec'} as const;
      const waiting = (installed: PluginListEntry['review'], staged: PluginListEntry['review']): PluginListEntry => {
        return plugin({
          review: installed,
          pendingUpdate: {
            digest: 'a'.repeat(64),
            version: '1.1.0',
            uploadedAt: '2026-12-28T10:00:00Z',
            size: 1024,
            needsApproval: true,
            changes: {needsApproval: true, backendFiles: true, otherFiles: false},
            entry: plugin({version: '1.1.0', review: staged}),
          },
        } as Partial<PluginListEntry>);
      };
      const cases = [
        {item: waiting(withoutScript, withScript), expected: undefined},
        {item: waiting(withScript, withoutScript), expected: scriptText},
      ];

      for (const {item, expected} of cases) {
        const {component, target} = mountInstalledPluginList({items: [item], confirmingName: item.name});

        expect(target.querySelector('.mndw-installed__delete-hint')?.textContent?.trim()).toBe(expected);

        void unmount(component);
      }
    });

    it('shows the author removal note as plain text under the host caption', () => {
      const note = 'Delete <b>Home VPN</b> & <img src=x onerror="boom()"> in the router interface.';
      const {component, target} = mountInstalledPluginList({
        items: [plugin({removalNote: note})],
        confirmingName: 'network-tools',
      });
      const label = target.querySelector('.mndw-installed__removal-note-label');
      const text = target.querySelector('.mndw-installed__removal-note-text');

      expect(label?.textContent?.trim()).toBe('From the plugin:');
      expect(text?.textContent).toBe(note);
      expect(text?.getAttribute('tabindex')).toBe('0');
      expect(text?.getAttribute('role')).toBe('group');
      expect(text?.getAttribute('aria-labelledby')).toBe(label?.id);
      expect(target.querySelector('.mndw-installed__removal-note b, .mndw-installed__removal-note img')).toBeNull();

      const confirmation = target.querySelector('.mndw-installed__confirmation');
      const questionId = confirmation?.getAttribute('aria-labelledby');

      expect(confirmation?.getAttribute('role')).toBe('group');
      expect(questionId && target.querySelector(`#${questionId}`)?.textContent).toContain('Delete Network Tools?');
      expect(confirmation?.getAttribute('aria-describedby')).toContain(
        target.querySelector('.mndw-installed__delete-settings')?.id ?? '',
      );

      void unmount(component);
    });

    it('keeps both deletion boxes outside the long removal note', () => {
      const note = `Delete the saved server. ${'x'.repeat(380)}`;
      const {component, target} = mountInstalledPluginList({
        items: [plugin({removalNote: note})],
        confirmingName: 'network-tools',
        deletePackagesByName: {'network-tools': ['curl']},
      });
      const text = target.querySelector('.mndw-installed__removal-note-text');
      const deleteData = target.querySelector('.mndw-installed__delete-data');
      const deletePackages = target.querySelector('.mndw-installed__delete-packages');

      expect(text?.textContent).toBe(note);
      expect(deleteData).not.toBeNull();
      expect(deletePackages).not.toBeNull();
      expect(text?.contains(deleteData ?? null)).toBe(false);
      expect(text?.contains(deletePackages ?? null)).toBe(false);

      void unmount(component);
    });

    it('keeps the confirmation visible in a collapsed row and drops the Delete button while confirming', async () => {
      const {component, target} = mountInstalledPluginList({confirmingName: 'network-tools'});

      expect(target.querySelector('[slot="status"] .mndw-installed__confirmation')?.textContent)
        .toContain('Delete Network Tools?');

      await expandRows(target);
      expect(target.querySelector('.mndw-installed__delete')).toBeNull();

      void unmount(component);
    });
  });

  describe('problem rows', () => {
    it('shows the load failure reason and Retry without expanding the row', () => {
      const entry = plugin();

      replacePluginLoadStates([entry]);
      setPluginLoadState(entry.name, 'failed', 'timeout');

      const {component, target} = mountInstalledPluginList({items: [entry]});

      expect(rowFor(target, entry.name)?.hasAttribute('open')).toBe(false);
      expect(target.querySelector('.mndw-installed__details')).toBeNull();
      expect(target.querySelector('[slot="status"] .mndw-installed__load-failed-reason')?.textContent)
        .toContain(`${PLUGIN_LOAD_TIMEOUT_MS / 1_000} seconds`);
      expect(target.querySelector('[slot="status"] .mndw-installed__load-retry')).not.toBeNull();

      void unmount(component);
    });

    it('shows version and SDK warnings without expanding the row', () => {
      setPluginVersionWarnings('network-tools', [{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}]);

      const {component, target} = mountInstalledPluginList({
        items: [plugin({lock: {sdkVersion: '0.1.6', sharedDependencies: {}}})],
      });

      expect(target.querySelector('.mndw-installed__details')).toBeNull();
      expect(target.querySelectorAll('[slot="status"] .mndw-installed__version-warning')).toHaveLength(2);

      void unmount(component);
    });

    it('shows the last action error and the notice buttons without expanding the row', () => {
      const onRefresh = vi.fn();
      const onKeepNotice = vi.fn();
      const failed = mountInstalledPluginList({
        rowStateFor: () => ({state: 'error', message: 'Disable failed'}),
      });

      expect(failed.target.querySelector('[slot="status"] > .mndw-alert--danger')?.textContent)
        .toContain('Disable failed');
      void unmount(failed.component);

      const finishing = mountInstalledPluginList({
        rowStateFor: () => ({state: 'notice-finishing', message: 'Still finishing'}),
        onRefresh,
        onKeepNotice,
      });

      finishing.target.querySelector<HTMLElement>('.mndw-installed__refresh')?.click();
      finishing.target.querySelector<HTMLElement>('.mndw-installed__keep')?.click();

      expect(onRefresh).toHaveBeenCalledOnce();
      expect(onKeepNotice).toHaveBeenCalledWith('network-tools');
      void unmount(finishing.component);
    });
  });

  describe('search and state filter', () => {
    it('lists plugins by label, with a result count that is announced', () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Zulu']);
      expect(target.querySelector('.mndw-installed__results')?.getAttribute('role')).toBe('status');
      expect(target.querySelector('.mndw-installed__results')?.textContent?.trim()).toBe('Showing 4 of 4');
      expect(target.querySelector('.mndw-installed__search')?.getAttribute('aria-label')).toBe('Search plugins');
      expect(target.querySelector<HTMLElement & {label: string}>('.mndw-installed__filter')?.label)
        .toBe('Filter by state');

      void unmount(component);
    });

    it('uses the grid layout and the start chevron only at the mobile breakpoint', async () => {
      let matches = true;
      const listeners = new Set<(event: MediaQueryListEvent) => void>();
      const mobileQuery = {
        get matches(): boolean {
          return matches;
        },
        addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
          listeners.add(listener);
        },
        removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
          listeners.delete(listener);
        },
      } as unknown as MediaQueryList;

      vi.spyOn(window, 'matchMedia').mockReturnValue(mobileQuery);

      const {component, target} = mountInstalledPluginList();
      const filter = target.querySelector<MndwSegmented>('.mndw-installed__filter');
      const list = target.querySelector<MndwAccordion>('.mndw-installed__list');

      if (filter === null || list === null) {
        throw new Error('plugin state filter or list is missing');
      }

      try {
        await filter.updateComplete;
        expect(filter.layout).toBe('grid');
        expect(list.chevron).toBe('start');

        matches = false;

        for (const listener of listeners) {
          listener({matches} as MediaQueryListEvent);
        }

        flushSync();
        await filter.updateComplete;

        expect(filter.layout).toBe('row');
        expect(list.chevron).toBe('end');
      } finally {
        await unmount(component);
      }
    });

    it('searches by label, description and id', () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      search(target, 'zul');
      expect(shownLabels(target)).toEqual(['Zulu']);
      expect(target.querySelector('.mndw-installed__results')?.textContent?.trim()).toBe('Showing 1 of 4');

      search(target, 'PINGS');
      expect(shownLabels(target)).toEqual(['Alpha']);

      search(target, 'charlie');
      expect(shownLabels(target)).toEqual(['Charlie']);

      void unmount(component);
    });

    it('searches the localized label and description, not only the raw id', () => {
      const {component, target} = mountInstalledPluginList({
        items: [plugin({name: 'net-tools', label: 'Сетевые инструменты', description: 'Проверка узлов'})],
      });

      search(target, 'сетевые');
      expect(shownLabels(target)).toEqual(['Сетевые инструменты']);

      search(target, 'узлов');
      expect(shownLabels(target)).toEqual(['Сетевые инструменты']);

      search(target, 'missing');
      expect(shownLabels(target)).toEqual([]);

      void unmount(component);
    });

    it('filters by state and shows a count on every state', () => {
      const failing = plugin({name: 'delta', label: 'Delta'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('delta', 'failed', 'error');

      const {component, target} = mountInstalledPluginList({items: [...fleet(), failing]});

      expect(filterCounts(target)).toEqual({all: '5', enabled: '4', disabled: '1', attention: '1'});

      chooseState(target, 'enabled');
      expect(shownLabels(target)).toEqual(['Alpha', 'Charlie', 'Delta', 'Zulu']);

      chooseState(target, 'disabled');
      expect(shownLabels(target)).toEqual(['Bravo']);

      chooseState(target, 'attention');
      expect(shownLabels(target)).toEqual(['Delta']);
      expect(target.querySelector('.mndw-installed__results')?.textContent?.trim()).toBe('Showing 1 of 5');

      chooseState(target, 'all');
      expect(shownLabels(target)).toHaveLength(5);

      void unmount(component);
    });

    it('lets the counts follow the search', () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      search(target, 'bravo');

      expect(filterCounts(target)).toEqual({all: '1', enabled: '0', disabled: '1', attention: '0'});

      void unmount(component);
    });

    it('counts a version warning, an SDK mismatch, a row error and a load failure as needing attention', () => {
      const failing = plugin({name: 'delta', label: 'Delta'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('delta', 'failed', 'error');
      setPluginVersionWarnings('alpha', [{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}]);

      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({name: 'alpha', label: 'Alpha'}),
          plugin({name: 'bravo', label: 'Bravo', lock: {sdkVersion: '0.1.6', sharedDependencies: {}}}),
          plugin({name: 'charlie', label: 'Charlie'}),
          failing,
          plugin({name: 'echo', label: 'Echo'}),
        ],
        rowStateFor: (name) => (name === 'charlie' ? {state: 'error', message: 'Delete failed'} : undefined),
      });

      expect(filterCounts(target).attention).toBe('4');
      chooseState(target, 'attention');
      // Attention is a filter and a row marker; the rows keep the full list's name order.
      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);

      void unmount(component);
    });

    it('keeps a load failure in its name position', () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'timeout');

      const {component, target} = mountInstalledPluginList({
        items: [plugin({name: 'alpha', label: 'Alpha'}), failing, plugin({name: 'bravo', label: 'Bravo'})],
      });

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('says nothing matches and clears the search and the state filter', () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      chooseState(target, 'disabled');
      search(target, 'zulu');

      expect(shownLabels(target)).toEqual([]);
      expect(target.querySelector('.mndw-installed__no-matches')?.textContent).toContain('No plugins match');

      target.querySelector<HTMLElement>('.mndw-installed__clear-filters')?.click();
      flushSync();

      expect(shownLabels(target)).toHaveLength(4);
      expect(target.querySelector<HTMLElement & {value: string}>('.mndw-installed__search')?.value).toBe('');
      expect(target.querySelector<HTMLElement & {value: string}>('.mndw-installed__filter')?.value).toBe('all');
      expect(target.querySelector('.mndw-installed__no-matches')).toBeNull();

      void unmount(component);
    });

    it('keeps an opened row open while the list is filtered around it', async () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      (await triggerOf(rowFor(target, 'alpha')))?.click();
      flushSync();
      search(target, 'alpha');
      search(target, '');

      expect(rowFor(target, 'alpha')?.querySelector('.mndw-installed__details')).not.toBeNull();
      expect(rowFor(target, 'zulu')?.querySelector('.mndw-installed__details')).toBeNull();

      void unmount(component);
    });

    it('shows no toolbar and the empty state when nothing is installed', () => {
      const {component, target} = mountInstalledPluginList({items: []});

      expect(target.querySelector('.mndw-installed__toolbar')).toBeNull();
      expect(target.querySelector('.mndw-installed__results')).toBeNull();
      expect(target.querySelector('mndw-empty-state')).not.toBeNull();

      void unmount(component);
    });

    it('translates the toolbar texts', async () => {
      const {component, target} = mountInstalledPluginList({items: fleet()});

      try {
        await setLocale('ru');
        flushSync();

        expect(target.querySelector('.mndw-installed__search')?.getAttribute('aria-label')).toBe('Поиск плагинов');
        expect(target.querySelector('.mndw-installed__results')?.textContent?.trim()).toBe('Показано 4 из 4');
        expect(segmentFor(target, 'attention')?.textContent).toContain('Требуют внимания');
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });
  });
  describe('switch while the list refreshes', () => {
    it('keeps the clicked value after a successful change until the refreshed item arrives', () => {
      const entries = new SvelteMap<string, PluginListEntry>([['network-tools', plugin()]]);
      const rows = new SvelteMap<string, PluginRowState>();
      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        InstalledPluginList,
        {
          target,
          props: {
            get items() {
              return [...entries.values()];
            },
            confirmingName: null,
            rowStateFor: (name: string) => rows.get(name),
            capabilityVisible: false,
            capabilityAvailable: false,
            onEnable: vi.fn(),
            onDisable: vi.fn(),
            onCapabilityChange: vi.fn(),
            onDelete: vi.fn(),
            onRequestConfirm: vi.fn(),
            onCancelConfirm: vi.fn(),
            onRefresh: vi.fn(),
            onKeepNotice: vi.fn(),
          },
        },
      );

      flushSync();

      const toggle = target.querySelector<HTMLElement & {checked: boolean; disabled: boolean}>(
        '.mndw-installed__toggle',
      );

      toggle?.click();
      expect(toggle?.checked).toBe(true);
      rows.set('network-tools', {state: 'working', message: ''});
      flushSync();
      expect(toggle?.checked).toBe(true);
      expect(toggle?.disabled).toBe(true);

      // The mutation succeeded: the row state is gone, the list still holds the old item.
      rows.delete('network-tools');
      flushSync();
      expect(toggle?.checked).toBe(true);

      entries.set('network-tools', plugin({enabled: false}));
      flushSync();
      expect(toggle?.checked).toBe(false);
      expect(toggle?.disabled).toBe(false);

      void unmount(component);
    });

    describe('a capability grant', () => {
      const GRANT = 'persistent-rci-session:write';

      async function mountGrant({expanded = true}: {expanded?: boolean} = {}): Promise<{
        component: ReturnType<typeof mount>;
        target: HTMLElement;
        entries: SvelteMap<string, PluginListEntry>;
        rows: SvelteMap<string, PluginRowState>;
        onCapabilityChange: ReturnType<typeof vi.fn>;
        control: () => (HTMLElement & {checked: boolean; disabled: boolean}) | null;
      }> {
        const entries = new SvelteMap<string, PluginListEntry>([
          [
            'network-tools',
            plugin({
              review: {kind: 'service'},
              runtime: runtimeStatusForTest('blocked'),
              capabilities: [GRANT],
              capabilityGrants: {[GRANT]: false},
              activationBlockers: [{capability: GRANT, reason: 'not-granted'}],
            }),
          ],
        ]);
        const rows = new SvelteMap<string, PluginRowState>();
        const onCapabilityChange = vi.fn();
        const target = document.createElement('div');

        document.body.appendChild(target);

        const component = mount(
          InstalledPluginList,
          {
            target,
            props: {
              get items() {
                return [...entries.values()];
              },
              confirmingName: null,
              rowStateFor: (name: string) => rows.get(name),
              capabilityVisible: true,
              capabilityAvailable: true,
              onEnable: vi.fn(),
              onDisable: vi.fn(),
              onCapabilityChange,
              onRestart: vi.fn(),
              onDelete: vi.fn(),
              onRequestConfirm: vi.fn(),
              onCancelConfirm: vi.fn(),
              onRefresh: vi.fn(),
              onKeepNotice: vi.fn(),
            },
          },
        );

        flushSync();

        if (expanded) {
          await expandRows(target);
        }

        return {
          component,
          target,
          entries,
          rows,
          onCapabilityChange,
          control: () =>
            target.querySelector<HTMLElement & {checked: boolean; disabled: boolean}>(
              '.mndw-installed__capability-switch mndw-switch',
            ),
        };
      }

      it('leaves the switch off through a failed grant, without ever flipping it', async () => {
        const {component, rows, onCapabilityChange, control} = await mountGrant();
        const changes = vi.fn();

        control()?.addEventListener('change', changes);
        control()?.click();

        expect(onCapabilityChange).toHaveBeenCalledWith('network-tools', GRANT, true);
        expect(control()?.checked).toBe(false);

        rows.set('network-tools', {state: 'working', message: ''});
        flushSync();
        expect(control()?.checked).toBe(false);
        expect(control()?.disabled).toBe(true);

        rows.set('network-tools', {state: 'error', message: 'Grant failed'});
        flushSync();

        expect(control()?.checked).toBe(false);
        expect(control()?.disabled).toBe(false);
        expect(changes).not.toHaveBeenCalled();

        void unmount(component);
      });

      it('turns the switch on only when the refreshed item carries the grant, and requests a revoke the same way', async () => {
        const {component, entries, rows, onCapabilityChange, control} = await mountGrant();

        control()?.click();
        rows.set('network-tools', {state: 'working', message: ''});
        flushSync();
        rows.delete('network-tools');
        flushSync();
        expect(control()?.checked).toBe(false);

        entries.set('network-tools', plugin({capabilities: [GRANT], capabilityGrants: {[GRANT]: true}}));
        flushSync();
        expect(control()?.checked).toBe(true);

        control()?.click();

        expect(onCapabilityChange).toHaveBeenLastCalledWith('network-tools', GRANT, false);
        expect(control()?.checked).toBe(true);

        void unmount(component);
      });

      it('grants from Grant without expanding and moves focus to the row trigger once the blocker is gone', async () => {
        const {component, target, entries, rows, onCapabilityChange} = await mountGrant({expanded: false});
        const grant = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__grant');

        grant?.focus();
        grant?.click();

        expect(onCapabilityChange).toHaveBeenCalledWith('network-tools', GRANT, true);
        expect(target.querySelector('.mndw-installed__details')).toBeNull();

        rows.set('network-tools', {state: 'working', message: ''});
        flushSync();
        expect(grant?.disabled).toBe(true);

        rows.delete('network-tools');
        flushSync();
        entries.set('network-tools', plugin({capabilities: [GRANT], capabilityGrants: {[GRANT]: true}}));
        flushSync();

        expect(target.querySelector('.mndw-installed__grant')).toBeNull();
        await vi.waitFor(async () => {
          expect(await triggerFocused(rowFor(target, 'network-tools'))).toBe(true);
        });

        void unmount(component);
      });

      it('keeps Grant and shows the error, with focus back on Grant, when the request fails', async () => {
        const {component, target, rows, onCapabilityChange} = await mountGrant({expanded: false});
        const grant = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__grant');

        grant?.focus();
        grant?.click();
        rows.set('network-tools', {state: 'working', message: ''});
        flushSync();
        expect(grant?.disabled).toBe(true);

        rows.set('network-tools', {state: 'error', message: 'Grant failed'});
        flushSync();

        expect(onCapabilityChange).toHaveBeenCalledWith('network-tools', GRANT, true);
        expect(target.querySelector('[data-plugin] [slot="status"] > .mndw-alert--danger')?.textContent)
          .toContain('Grant failed');
        expect(target.querySelector('.mndw-installed__grant')).toBe(grant);
        expect(grant?.disabled).toBe(false);
        await vi.waitFor(() => {
          expect(document.activeElement).toBe(grant);
        });

        void unmount(component);
      });
    });
  });

  describe('a row the operator acted on keeps its place', () => {
    const service = {review: {kind: 'service'}} as Partial<PluginListEntry>;
    const runtimeOf = (state: RuntimeView['state'], extra: Partial<RuntimeView> = {}): RuntimeView =>
      runtimeStatusForTest(state, extra);
    const broken = (over: Partial<PluginListEntry> = {}): PluginListEntry =>
      plugin(
        {name: 'zeta', label: 'Zeta', ...service, runtime: runtimeOf('unavailable', {reason: 'failed'}),
          ...over} as Partial<
            PluginListEntry
          >,
      );
    const calm = (): PluginListEntry[] => [
      plugin({name: 'alpha', label: 'Alpha'}),
      plugin({name: 'bravo', label: 'Bravo'}),
    ];

    /** A list whose `items` follow a reactive map, like the page does after a refresh. */
    function mountRefreshing(
      initial: PluginListEntry[],
      extra: Record<string, unknown> = {},
    ): {component: ReturnType<typeof mount>; target: HTMLElement; entries: SvelteMap<string, PluginListEntry>} {
      const entries = new SvelteMap<string, PluginListEntry>(initial.map((entry) => [entry.name, entry]));
      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        InstalledPluginList,
        {
          target,
          props: {
            get items() {
              return [...entries.values()];
            },
            confirmingName: null,
            rowStateFor: () => undefined,
            capabilityVisible: false,
            capabilityAvailable: false,
            onEnable: vi.fn(),
            onDisable: vi.fn(),
            onCapabilityChange: vi.fn(),
            onRestart: vi.fn(),
            onDelete: vi.fn(),
            onRequestConfirm: vi.fn(),
            onCancelConfirm: vi.fn(),
            onRefresh: vi.fn(),
            onKeepNotice: vi.fn(),
            ...extra,
          },
        },
      );

      flushSync();

      return {component, target, entries};
    }

    it('keeps a failed plugin in place after the operator disables it', () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'error');

      const {component, target, entries} = mountRefreshing([...calm(), failing]);

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);

      const toggle = rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__toggle');

      toggle?.focus();
      toggle?.click();
      flushSync();
      entries.set('zeta', {...failing, enabled: false});
      flushSync();

      // The disabled plugin no longer fails, yet its row stays where its name puts it and still holds the focus.
      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);
      expect(rowFor(target, 'zeta')?.querySelector('.mndw-installed__toggle')).toBe(toggle);
      expect(document.activeElement).toBe(toggle);

      search(target, 'a');
      search(target, '');

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('keeps a row in place after a restart fixes its backend', async () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      await expandRows(target);
      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      const restart = rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__restart');

      restart?.focus();
      restart?.click();
      flushSync();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);
      expect(document.activeElement).toBe(restart);

      chooseState(target, 'enabled');
      chooseState(target, 'all');

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('keeps a row in place after a successful retry', async () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});

      vi.spyOn(pluginLoader, 'retryPluginLoad').mockResolvedValue(true);
      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'error');

      const {component, target} = mountRefreshing([...calm(), failing]);

      rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__load-retry')
        ?.click();
      setPluginLoadState('zeta', 'loaded');

      await vi.waitFor(() => {
        expect(target.querySelector('.mndw-installed__load-retry')).toBeNull();
      });

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);
      // The Retry button is gone: focus continues from the same row's trigger.
      await vi.waitFor(async () => {
        expect(await triggerFocused(rowFor(target, 'zeta'))).toBe(true);
      });

      chooseState(target, 'enabled');

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('gives focus back to Retry when the operator\'s retry fails', async () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});
      const retry = vi.spyOn(pluginLoader, 'retryPluginLoad').mockResolvedValue(false);

      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'error');

      const {component, target} = mountRefreshing([...calm(), failing]);
      const button = rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__load-retry');

      button?.focus();
      button?.click();

      await vi.waitFor(() => {
        expect(retry).toHaveBeenCalledWith('zeta');
        expect(document.activeElement).toBe(rowFor(target, 'zeta')?.querySelector('.mndw-installed__load-retry'));
      });

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('does not move focus for a retry the operator did not click', async () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});
      const outside = document.createElement('button');

      document.body.appendChild(outside);
      vi.spyOn(pluginLoader, 'retryPluginLoad').mockResolvedValue(true);
      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'error');

      const {component, target} = mountRefreshing([...calm(), failing]);

      outside.focus();
      // An automatic retry loads the plugin without a click on the row.
      setPluginLoadState('zeta', 'loaded');
      await tick();
      flushSync();

      expect(target.querySelector('.mndw-installed__load-retry')).toBeNull();
      expect(document.activeElement).toBe(outside);

      outside.remove();
      void unmount(component);
    });

    it('keeps one order through a second action on the same row', () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'error');

      const {component, target, entries} = mountRefreshing([...calm(), failing]);
      const toggle = (): HTMLElement | null | undefined =>
        rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__toggle');
      const control = toggle();

      control?.focus();
      control?.click();
      flushSync();
      entries.set('zeta', {...failing, enabled: false});
      flushSync();

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);

      toggle()?.click();
      flushSync();

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);

      entries.set('zeta', {...failing, enabled: true});
      flushSync();

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zeta']);
      expect(rowFor(target, 'zeta')?.querySelector('.mndw-installed__toggle')).toBe(control);
      expect(document.activeElement).toBe(control);

      void unmount(component);
    });

    it('forgets the pin of a deleted plugin, so the same name coming back starts clean', async () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      await expandRows(target);
      rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__restart')
        ?.click();
      flushSync();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      entries.delete('zeta');
      flushSync();
      // Back without a `reveal`, calm: it takes its name position like any other row.
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('keeps a row in place after a delete is cancelled', () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()], {confirmingName: 'zeta'});

      target.querySelector<HTMLElement>('.mndw-installed__cancel')?.click();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('keeps a row in place after a capability is granted', async () => {
      const blocked = plugin({
        name: 'zeta',
        label: 'Zeta',
        review: {kind: 'service'},
        runtime: runtimeStatusForTest('blocked'),
        capabilities: ['persistent-rci-session:write'],
        activationBlockers: [{capability: 'persistent-rci-session:write', reason: 'not-granted'}],
      } as Partial<PluginListEntry>);
      const onCapabilityChange = vi.fn();
      const {component, target, entries} = mountRefreshing(
        [...calm(), blocked],
        {
          capabilityVisible: true,
          capabilityAvailable: true,
          onCapabilityChange,
        },
      );

      await expandRows(target);
      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      const control = rowFor(target, 'zeta')?.querySelector<HTMLElement>(
        '.mndw-installed__capability-switch mndw-switch',
      );

      control?.focus();
      control?.click();
      entries.set('zeta', plugin({name: 'zeta', label: 'Zeta', capabilities: ['persistent-rci-session:write']}));
      flushSync();

      expect(onCapabilityChange).toHaveBeenCalledWith('zeta', 'persistent-rci-session:write', true);
      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);
      expect(document.activeElement).toBe(control);

      void unmount(component);
    });

    it('keeps rows that change on their own in name order', () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken({runtime: runtimeOf('ready')})]);

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      entries.set('zeta', broken());
      flushSync();

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });

    it('keeps a row in its name position when a neighbour changes on its own', async () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      await expandRows(target);
      rowFor(target, 'alpha')?.querySelector<HTMLElement>('.mndw-installed__toggle')
        ?.click();
      flushSync();
      entries.set('bravo', plugin({name: 'bravo', label: 'Bravo', approval: 'pending'} as Partial<PluginListEntry>));
      flushSync();

      expect(shownLabels(target).map((label) => label.split(/\s/)[0])).toEqual(['Alpha', 'Bravo', 'Zeta']);

      void unmount(component);
    });
  });

  describe('a row the operator acted on stays under the state filter', () => {
    const service = {review: {kind: 'service'}} as Partial<PluginListEntry>;
    const runtimeOf = (state: RuntimeView['state'], extra: Partial<RuntimeView> = {}): RuntimeView =>
      runtimeStatusForTest(state, extra);
    const broken = (over: Partial<PluginListEntry> = {}): PluginListEntry =>
      plugin(
        {name: 'zeta', label: 'Zeta', ...service, runtime: runtimeOf('unavailable', {reason: 'failed'}),
          ...over} as Partial<
            PluginListEntry
          >,
      );
    const calm = (): PluginListEntry[] => [
      plugin({name: 'alpha', label: 'Alpha'}),
      plugin({name: 'bravo', label: 'Bravo', enabled: false}),
    ];
    const names = (target: HTMLElement): string[] => shownLabels(target).map((label) => label.split(/\s/)[0] ?? '');

    function mountRefreshing(
      initial: PluginListEntry[],
    ): {component: ReturnType<typeof mount>; target: HTMLElement; entries: SvelteMap<string, PluginListEntry>} {
      const entries = new SvelteMap<string, PluginListEntry>(initial.map((entry) => [entry.name, entry]));
      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        InstalledPluginList,
        {
          target,
          props: {
            get items() {
              return [...entries.values()];
            },
            confirmingName: null,
            rowStateFor: () => undefined,
            capabilityVisible: false,
            capabilityAvailable: false,
            onEnable: vi.fn(),
            onDisable: vi.fn(),
            onCapabilityChange: vi.fn(),
            onRestart: vi.fn(),
            onDelete: vi.fn(),
            onRequestConfirm: vi.fn(),
            onCancelConfirm: vi.fn(),
            onRefresh: vi.fn(),
            onKeepNotice: vi.fn(),
          },
        },
      );

      flushSync();

      return {component, target, entries};
    }

    it('keeps a row under Needs attention after a restart fixes its backend, with focus on Restart', async () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      chooseState(target, 'attention');
      await expandRows(target);
      expect(names(target)).toEqual(['Zeta']);

      const restart = rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__restart');

      restart?.focus();
      restart?.click();
      flushSync();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      expect(names(target)).toEqual(['Zeta']);
      expect(rowFor(target, 'zeta')?.querySelector('.mndw-installed__restart')).toBe(restart);
      expect(document.activeElement).toBe(restart);

      void unmount(component);
    });

    it('keeps a failed plugin under Needs attention after the operator disables it, with focus on the switch', () => {
      const failing = broken();
      const {component, target, entries} = mountRefreshing([...calm(), failing]);

      chooseState(target, 'attention');

      const toggle = rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__toggle');

      toggle?.focus();
      toggle?.click();
      flushSync();
      entries.set('zeta', {...failing, enabled: false});
      flushSync();

      expect(names(target)).toEqual(['Zeta']);
      expect(rowFor(target, 'zeta')?.querySelector('.mndw-installed__toggle')).toBe(toggle);
      expect(document.activeElement).toBe(toggle);

      void unmount(component);
    });

    it('keeps a row under Needs attention after a successful retry, with focus on its trigger', async () => {
      const failing = plugin({name: 'zeta', label: 'Zeta'});

      vi.spyOn(pluginLoader, 'retryPluginLoad').mockResolvedValue(true);
      replacePluginLoadStates([failing]);
      setPluginLoadState('zeta', 'failed', 'error');

      const {component, target} = mountRefreshing([...calm(), failing]);

      chooseState(target, 'attention');
      expect(names(target)).toEqual(['Zeta']);

      rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__load-retry')
        ?.click();
      setPluginLoadState('zeta', 'loaded');

      await vi.waitFor(() => {
        expect(target.querySelector('.mndw-installed__load-retry')).toBeNull();
      });

      expect(names(target)).toEqual(['Zeta']);
      await vi.waitFor(async () => {
        expect(await triggerFocused(rowFor(target, 'zeta'))).toBe(true);
      });

      void unmount(component);
    });

    it('keeps a plugin under Disabled after the operator enables it, with focus on the switch', () => {
      const {component, target, entries} = mountRefreshing(calm());

      chooseState(target, 'disabled');
      expect(names(target)).toEqual(['Bravo']);

      const toggle = rowFor(target, 'bravo')?.querySelector<HTMLElement>('.mndw-installed__toggle');

      toggle?.focus();
      toggle?.click();
      flushSync();
      entries.set('bravo', plugin({name: 'bravo', label: 'Bravo', enabled: true}));
      flushSync();

      expect(names(target)).toEqual(['Bravo']);
      expect(document.activeElement).toBe(toggle);

      void unmount(component);
    });

    it('keeps a plugin under Enabled after the operator disables it', () => {
      const {component, target, entries} = mountRefreshing(calm());

      chooseState(target, 'enabled');
      expect(names(target)).toEqual(['Alpha']);

      rowFor(target, 'alpha')?.querySelector<HTMLElement>('.mndw-installed__toggle')
        ?.click();
      flushSync();
      entries.set('alpha', plugin({name: 'alpha', label: 'Alpha', enabled: false}));
      flushSync();

      expect(names(target)).toEqual(['Alpha']);

      void unmount(component);
    });

    it.each([
      ['a search', (target: HTMLElement) => search(target, 'zeta')],
      ['a state filter change', (target: HTMLElement) => {
        chooseState(target, 'all');
        chooseState(target, 'attention');
      }],
    ])('lets the row go on %s', async (_name, change) => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      chooseState(target, 'attention');
      await expandRows(target);
      rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__restart')
        ?.click();
      flushSync();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();
      expect(names(target)).toEqual(['Zeta']);

      change(target);

      expect(target.querySelector('.mndw-installed__no-matches')).not.toBeNull();

      void unmount(component);
    });

    it('still drops a row that stops needing attention on its own', () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      chooseState(target, 'attention');
      expect(names(target)).toEqual(['Zeta']);

      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      expect(target.querySelector('.mndw-installed__no-matches')).not.toBeNull();

      void unmount(component);
    });

    it('does not keep a neighbour that changes on its own next to the row the operator acted on', async () => {
      const {component, target, entries} = mountRefreshing([
        ...calm(),
        broken(),
        broken({name: 'yankee', label: 'Yankee'}),
      ]);

      chooseState(target, 'attention');
      await expandRows(target);
      rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__restart')
        ?.click();
      flushSync();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      entries.set('yankee', broken({name: 'yankee', label: 'Yankee', runtime: runtimeOf('ready')}));
      flushSync();

      expect(names(target)).toEqual(['Zeta']);

      void unmount(component);
    });

    it('lets the counts follow the real state, so a kept row can exceed its count', async () => {
      const {component, target, entries} = mountRefreshing([...calm(), broken()]);

      chooseState(target, 'attention');
      expect(filterCounts(target).attention).toBe('1');

      await expandRows(target);
      rowFor(target, 'zeta')?.querySelector<HTMLElement>('.mndw-installed__restart')
        ?.click();
      flushSync();
      entries.set('zeta', broken({runtime: runtimeOf('ready')}));
      flushSync();

      // One row listed under a filter that counts none: the "shown of total" line tells how many are listed.
      expect(filterCounts(target).attention).toBe('0');
      expect(filterCounts(target).enabled).toBe('2');
      expect(names(target)).toEqual(['Zeta']);
      expect(target.querySelector('.mndw-installed__results')?.textContent).toContain('1');

      void unmount(component);
    });
  });

  describe('status label beside the dot', () => {
    const runtimeOf = (state: RuntimeView['state'], extra: Partial<RuntimeView> = {}): RuntimeView =>
      runtimeStatusForTest(state, extra);
    const service = {review: {kind: 'service'}} as Partial<PluginListEntry>;
    const exec = {review: {kind: 'exec'}} as Partial<PluginListEntry>;
    const statusOf = (target: HTMLElement, name: string): string =>
      rowFor(target, name)?.querySelector('.mndw-installed__status')?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const dotOf = statusDotOf;

    it.each(
      [
        ['disabled', {enabled: false}, 'Disabled', 'disabled', 0],
        ['disabled runtime state', {...service, runtime: runtimeOf('disabled')}, 'Disabled', 'disabled', 0],
        ['under maintenance', {...service, runtime: runtimeOf('maintenance')}, 'Under maintenance', 'warning', 1],
        ['not approved', {...service, runtime: runtimeOf('not-approved')}, 'Awaiting approval', 'warning', 1],
        ['blocked', {...service, runtime: runtimeOf('blocked')}, 'Blocked', 'warning', 1],
        ['incompatible state', {...service, runtime: runtimeOf('incompatible')}, 'Incompatible', 'warning', 1],
        ['no backend', {}, 'Running', 'running', 0],
        ['ready', {...service, runtime: runtimeOf('ready')}, 'Running', 'running', 0],
        ['idle exec', {...exec, runtime: runtimeOf('ready')}, 'Enabled', 'running', 0],
        ['starting', {...service, runtime: runtimeOf('starting')}, 'Starting…', 'warning', 1],
        [
          'capacity_blocked',
          {...service, runtime: runtimeOf('unavailable', {reason: 'capacity'})},
          'Waiting for a free slot',
          'warning',
          1,
        ],
        [
          'backoff',
          {...service, runtime: runtimeOf('unavailable', {reason: 'backoff'})},
          'Restarting after a failure',
          'warning',
          1,
        ],
        [
          'incompatible',
          {...service, runtime: runtimeOf('incompatible', {compatible: false})},
          'Incompatible',
          'warning',
          1,
        ],
        ['failed', {...service, runtime: runtimeOf('unavailable', {reason: 'failed'})}, 'Failed', 'failed', 1],
        [
          'failed with a reason',
          {...service, runtime: runtimeOf('unavailable', {reason: 'failed', lastError: 'exit status 1'})},
          'Error: exit status 1',
          'failed',
          1,
        ],
        [
          'failed with a last exit',
          {...service, runtime: runtimeOf('unavailable', {reason: 'failed', lastExit: 'exit status 1'})},
          'Failed',
          'failed',
          1,
        ],
        ['stopped service', {...service, runtime: runtimeOf('unavailable')}, 'Backend stopped', 'warning', 1],
      ] as const,
    )('%s: one label beside the dot, the dot tone and the attention flag agree', (
      _name,
      over,
      label,
      tone,
      attention,
    ) => {
      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({name: 'svc', label: 'Svc', ...over} as Partial<PluginListEntry>),
          plugin({name: 'calm', label: 'Aaa'}),
        ],
      });
      const dot = dotOf(target, 'svc');

      expect(statusOf(target, 'svc')).toBe(label);

      const state = tone === 'running'
        ? 'success'
        : tone === 'failed'
        ? 'danger'
        : tone === 'disabled'
        ? 'neutral'
        : tone;

      expect(dot?.state).toBe(state);
      expect(dot?.label).toBe(label);
      expect(rowFor(target, 'svc')?.querySelector('.mndw-installed__runtime')).toBeNull();
      expect(rowFor(target, 'svc')?.querySelector('.mndw-installed__details')).toBeNull();
      expect(filterCounts(target).attention).toBe(String(attention));
      // Attention only adds the filter membership and the marker: every row stays in name order.
      expect(shownLabels(target)).toEqual(['Aaa', 'Svc']);

      void unmount(component);
    });

    it('shows a load failure as an error with its reason', () => {
      const failing = plugin({name: 'broken', label: 'Broken'});

      replacePluginLoadStates([failing]);
      setPluginLoadState('broken', 'failed', 'error');

      const {component, target} = mountInstalledPluginList({items: [failing]});

      expect(statusOf(target, 'broken')).toBe('Error: The plugin file did not load or contains an error');
      expect(dotOf(target, 'broken')?.state).toBe('danger');
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('does not flag the backend of a disabled plugin and shows the backend line once when expanded', async () => {
      const off = mountInstalledPluginList({
        items: [plugin({...service, enabled: false, runtime: runtimeOf('disabled')} as Partial<PluginListEntry>)],
      });

      expect(statusOf(off.target, 'network-tools')).toBe('Disabled');
      expect(filterCounts(off.target).attention).toBe('0');
      void unmount(off.component);

      const on = mountInstalledPluginList({
        items: [
          plugin({...service, runtime: runtimeOf('unavailable', {reason: 'backoff'})} as Partial<PluginListEntry>),
        ],
      });

      await expandRows(on.target);
      expect(on.target.querySelectorAll('.mndw-installed__runtime')).toHaveLength(1);
      void unmount(on.component);
    });

    it('shows Starting instead of "Backend stopped" while a restart is in flight or just finished', () => {
      const restart =
        (state: 'working' | 'reconciling' | 'outcome-unknown') => (name: string): PluginRowState | undefined =>
          name === 'svc' ? {state, message: '', operation: {kind: 'restart'}} : undefined;

      for (const state of ['working', 'reconciling', 'outcome-unknown'] as const) {
        const {component, target} = mountInstalledPluginList({
          items: [plugin({name: 'svc', ...service, runtime: runtimeOf('maintenance')} as Partial<PluginListEntry>)],
          rowStateFor: restart(state),
        });

        expect(statusOf(target, 'svc')).toBe('Starting…');
        void unmount(component);
      }

      const other = mountInstalledPluginList({
        items: [plugin({name: 'svc', ...service, runtime: runtimeOf('unavailable')} as Partial<PluginListEntry>)],
        rowStateFor: () => ({state: 'working', message: '', operation: {kind: 'disable'}}),
      });

      expect(statusOf(other.target, 'svc')).toBe('Backend stopped');
      void unmount(other.component);
    });

    it('keeps a starting row in name order while it counts as needing attention', () => {
      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({name: 'zulu', label: 'Zulu', ...service, runtime: runtimeOf('starting')} as Partial<PluginListEntry>),
          plugin({name: 'alpha', label: 'Alpha'}),
          plugin(
            {name: 'broken', label: 'Mid', ...service,
              runtime: runtimeOf('unavailable', {reason: 'backoff'})} as Partial<PluginListEntry>,
          ),
        ],
      });

      expect(shownLabels(target)).toEqual(['Alpha', 'Mid', 'Zulu']);
      expect(filterCounts(target).attention).toBe('2');

      void unmount(component);
    });

    it('translates the labels', async () => {
      await setLocale('ru');

      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({name: 'a', label: 'A', enabled: false}),
          plugin({name: 'b', label: 'B', ...service, runtime: runtimeOf('starting')} as Partial<PluginListEntry>),
          plugin({name: 'c', label: 'C', ...service, runtime: runtimeOf('unavailable')} as Partial<PluginListEntry>),
          plugin(
            {name: 'd', label: 'D', ...service,
              runtime: runtimeOf('unavailable', {reason: 'failed', lastError: 'exit 1'})} as Partial<
                PluginListEntry
              >,
          ),
        ],
      });

      try {
        expect(statusOf(target, 'a')).toBe('Выключен');
        expect(statusOf(target, 'b')).toBe('Запускается…');
        expect(statusOf(target, 'c')).toBe('Бэкенд остановлен');
        expect(statusOf(target, 'd')).toBe('Ошибка: exit 1');
      } finally {
        void unmount(component);
        await setLocale('en');
      }
    });
  });

  describe('blocked backend on the row', () => {
    const runtimeOf = (state: RuntimeView['state'], extra: Partial<RuntimeView> = {}): RuntimeView =>
      runtimeStatusForTest(state, extra);
    const service = {review: {kind: 'service'}} as Partial<PluginListEntry>;
    const notGranted = {capability: 'persistent-rci-session:write', reason: 'not-granted'} as const;
    const noToken = {
      capability: 'persistent-rci-session:write',
      reason: 'prerequisite-unavailable',
      prerequisite: 'controller-token',
    } as const;
    const declares = {capabilities: ['persistent-rci-session:write']} as Partial<PluginListEntry>;

    it('shows the reasons in the label, with a warning dot and a place in Needs attention', () => {
      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({name: 'mws', label: 'MWS', ...service, runtime: runtimeOf('blocked'),
            activationBlockers: [notGranted, noToken]}),
          plugin({name: 'calm', label: 'Aaa'}),
        ],
      });
      const row = rowFor(target, 'mws');
      const status = row?.querySelector('.mndw-installed__status');

      expect(row?.querySelector('.mndw-installed__details')).toBeNull();
      expect(status?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
        'Waiting: Persistent RCI write permission; controller token unavailable',
      );
      expect(status?.querySelector('a')?.getAttribute('href')).toBe('/settings/general');
      expect(statusDotOf(target, 'mws')?.state).toBe('warning');
      expect(statusDotOf(target, 'mws')?.state).not.toBe('success');
      expect(row?.querySelector('.mndw-installed__runtime')).toBeNull();
      expect(filterCounts(target).attention).toBe('1');
      expect(shownLabels(target)).toEqual(['Aaa', 'MWS']);

      void unmount(component);
    });

    it('says a plugin the device cannot run is not available, with no attention and a locked switch while off', () => {
      const routerMode = {
        capability: 'mws-controller',
        reason: 'prerequisite-unavailable',
        prerequisite: 'router-mode',
      } as const;
      const noComponent = {...routerMode, prerequisite: 'mws-component'} as const;
      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({name: 'mws', label: 'MWS', ...service, runtime: runtimeOf('blocked'),
            activationBlockers: [routerMode, noComponent, notGranted]}),
          plugin({name: 'mws-off', label: 'MWS off', ...service, enabled: false, runtime: runtimeOf('disabled'),
            activationBlockers: [routerMode]}),
          plugin({name: 'unknown', label: 'Unknown', ...service, enabled: false, runtime: runtimeOf('disabled'),
            activationBlockers: [{...routerMode, prerequisite: 'device-mode'}]}),
        ],
      });
      const statusOf = (name: string): string | undefined =>
        rowFor(target, name)?.querySelector('.mndw-installed__status')?.textContent?.replace(/\s+/g, ' ').trim();
      const switchOf = (name: string): (HTMLElement & {disabled?: boolean}) | null | undefined =>
        rowFor(target, name)?.querySelector<HTMLElement & {disabled?: boolean}>('.mndw-installed__toggle');

      expect(statusOf('mws')).toBe(
        'Not available: this device is not in router mode; this firmware has no MWS component',
      );
      expect(statusOf('mws-off')).toBe('Not available: this device is not in router mode');
      expect(statusOf('unknown')).toBe('Not available: device mode not known yet');
      expect(rowFor(target, 'mws')?.querySelector('.mndw-installed__status a')).toBeNull();
      expect(statusDotOf(target, 'mws')?.state).not.toBe('warning');
      expect(filterCounts(target).attention).toBe('0');
      // Turning it off stays possible; turning it on is refused by the daemon, so the switch is locked.
      expect(switchOf('mws')?.disabled).toBe(false);
      expect(switchOf('mws-off')?.disabled).toBe(true);
      // The status line already says why, and a disabled switch takes no focus, so there is no hint.
      expect(hintOf(switchOf('mws-off'))).toBe('');
      expect(hintOf(switchOf('mws'))).not.toBe('');

      void unmount(component);
    });

    it('reports a blocker as waiting without a link for a grant', () => {
      const {component, target} = mountInstalledPluginList({
        capabilityVisible: true,
        capabilityAvailable: true,
        items: [plugin({...service, runtime: runtimeOf('blocked'), activationBlockers: [notGranted]})],
      });

      expect(target.querySelector('.mndw-installed__status')?.textContent).toContain(
        'Waiting: Persistent RCI write permission',
      );
      expect(target.querySelector('.mndw-installed__status a')).toBeNull();
      expect(hasStatusDotState(target, 'warning')).toBe(true);
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('names the read permission for a read blocker', () => {
      const {component, target} = mountInstalledPluginList({
        items: [plugin({
          ...service,
          runtime: runtimeOf('blocked'),
          activationBlockers: [{capability: 'persistent-rci-session:read', reason: 'not-granted'}],
        })],
      });

      expect(target.querySelector('.mndw-installed__status')?.textContent).toContain(
        'Persistent RCI read permission',
      );

      void unmount(component);
    });

    it('Grant requests the missing capability without expanding the row', () => {
      const onCapabilityChange = vi.fn();
      const {component, target} = mountInstalledPluginList({
        capabilityVisible: true,
        capabilityAvailable: true,
        onCapabilityChange,
        items: [plugin({...service, ...declares, runtime: runtimeOf('blocked'), activationBlockers: [notGranted]})],
      });
      const grant = target.querySelector<HTMLElement>('.mndw-installed__grant');

      expect(grant?.textContent?.trim()).toBe('Grant');
      expect(target.querySelector('.mndw-installed__details')).toBeNull();

      grant?.click();

      expect(onCapabilityChange).toHaveBeenCalledWith('network-tools', 'persistent-rci-session:write', true);
      expect(target.querySelector('.mndw-installed__details')).toBeNull();

      void unmount(component);
    });

    it('offers no Grant button when the capability switches are hidden or nothing waits on a grant', () => {
      const hidden = mountInstalledPluginList({
        capabilityVisible: false,
        items: [plugin({...service, ...declares, runtime: runtimeOf('blocked'), activationBlockers: [notGranted]})],
      });

      expect(hidden.target.querySelector('.mndw-installed__grant')).toBeNull();
      void unmount(hidden.component);

      const token = mountInstalledPluginList({
        capabilityVisible: true,
        items: [plugin({...service, ...declares, runtime: runtimeOf('blocked'), activationBlockers: [noToken]})],
      });

      expect(token.target.querySelector('.mndw-installed__grant')).toBeNull();
      expect(token.target.querySelector('.mndw-installed__status a')?.getAttribute('href')).toBe('/settings/general');
      void unmount(token.component);
    });

    describe('a controller token the daemon cannot use', () => {
      const props = {capabilityVisible: true, capabilityAvailable: false} as const;
      const item = (extra: Partial<PluginListEntry> = {}): PluginListEntry =>
        plugin({...service, ...declares, runtime: runtimeOf('blocked'), activationBlockers: [notGranted], ...extra});

      it('offers no Grant, only the Settings link, when the grant switch cannot be turned on', () => {
        const {component, target} = mountInstalledPluginList({...props, items: [item()]});

        expect(target.querySelector('.mndw-installed__grant')).toBeNull();
        expect(target.querySelector('.mndw-installed__status a')?.getAttribute('href')).toBe('/settings/general');

        void unmount(component);
      });

      it('names a rejected token beside the missing grant on the incident shape', () => {
        const {component, target} = mountInstalledPluginList({...props, controllerSupport: 'invalid', items: [item()]});
        const status = target.querySelector('.mndw-installed__status');

        expect(status?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
          'Waiting: Persistent RCI write permission; controller token rejected',
        );
        expect(status?.textContent).not.toContain('unavailable');
        expect(target.querySelector('.mndw-installed__grant')).toBeNull();
        expect(status?.querySelector('a')?.getAttribute('href')).toBe('/settings/general');
        expect(hasStatusDotState(target, 'warning')).toBe(true);
        expect(filterCounts(target).attention).toBe('1');

        void unmount(component);
      });

      it('flags a rejected token on a running backend with no blocker from the daemon', () => {
        const {component, target} = mountInstalledPluginList({
          ...props,
          controllerSupport: 'invalid',
          items: [item({runtime: runtimeOf('ready'), activationBlockers: undefined})],
        });

        expect(target.querySelector('.mndw-installed__status')?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
          'Waiting: controller token rejected',
        );
        expect(hasStatusDotState(target, 'warning')).toBe(true);
        expect(filterCounts(target).attention).toBe('1');

        void unmount(component);
      });

      it.each(['needs-token', 'unknown'] as const)('says the token is missing for %s support, once', (support) => {
        const {component, target} = mountInstalledPluginList({
          ...props,
          controllerSupport: support,
          items: [item({runtime: runtimeOf('blocked'), activationBlockers: [notGranted, noToken]})],
        });
        const text = target.querySelector('.mndw-installed__status')?.textContent?.replace(/\s+/g, ' ') ?? '';

        expect(text).toContain('controller token missing');
        expect(text.match(/controller token/g)).toHaveLength(1);
        expect(target.querySelector('.mndw-installed__grant')).toBeNull();

        void unmount(component);
      });

      it.each([['supported'], [undefined]] as const)('adds nothing when support is %s', (support) => {
        const {component, target} = mountInstalledPluginList({
          capabilityVisible: true,
          capabilityAvailable: support === 'supported',
          controllerSupport: support,
          items: [item({runtime: runtimeOf('ready'), activationBlockers: undefined})],
        });

        expect(target.querySelector('.mndw-installed__status')?.textContent?.trim()).toBe('Running');
        expect(filterCounts(target).attention).toBe('0');

        void unmount(component);
      });

      it('leaves plugins that do not use persistent RCI alone', () => {
        const {component, target} = mountInstalledPluginList({
          ...props,
          controllerSupport: 'invalid',
          items: [plugin({...service, runtime: runtimeOf('ready')})],
        });

        expect(target.querySelector('.mndw-installed__status')?.textContent?.trim()).toBe('Running');

        void unmount(component);
      });

      it('translates the rejected and missing reasons', async () => {
        await setLocale('ru');

        const rejected = mountInstalledPluginList({...props, controllerSupport: 'invalid', items: [item()]});
        const missing = mountInstalledPluginList({...props, controllerSupport: 'needs-token', items: [item()]});

        try {
          expect(rejected.target.querySelector('.mndw-installed__status')?.textContent).toContain(
            'токен контроллера отклонён',
          );
          expect(missing.target.querySelector('.mndw-installed__status')?.textContent).toContain(
            'токен контроллера отсутствует',
          );
        } finally {
          void unmount(rejected.component);
          void unmount(missing.component);
          await setLocale('en');
        }
      });
    });

    it('keeps a failed backend red and shows nothing for a disabled plugin or an empty list', () => {
      const failed = mountInstalledPluginList({
        items: [plugin({...service, runtime: runtimeOf('unavailable', {reason: 'failed'}), activationBlockers: []})],
      });

      expect(statusDotOf(failed.target, 'network-tools')?.state).toBe('danger');
      expect(failed.target.querySelector('.mndw-installed__status')?.textContent).toContain('Failed');
      void unmount(failed.component);

      const off = mountInstalledPluginList({
        items: [plugin({...service, enabled: false, runtime: runtimeOf('disabled'), activationBlockers: [notGranted]})],
      });

      expect(off.target.querySelector('.mndw-installed__status')?.textContent?.trim()).toBe('Disabled');
      expect(filterCounts(off.target).attention).toBe('0');
      void unmount(off.component);

      const none = mountInstalledPluginList({
        items: [plugin({...service, runtime: runtimeOf('ready'), activationBlockers: []})],
      });

      expect(none.target.querySelector('.mndw-installed__status')?.textContent?.trim()).toBe('Running');
      expect(filterCounts(none.target).attention).toBe('0');
      void unmount(none.component);
    });

    it('translates the reasons and the Grant button', async () => {
      await setLocale('ru');

      const {component, target} = mountInstalledPluginList({
        capabilityVisible: true,
        capabilityAvailable: true,
        items: [
          plugin({...service, ...declares, runtime: runtimeOf('blocked'), activationBlockers: [notGranted, noToken]}),
        ],
      });

      try {
        const text = target.querySelector('.mndw-installed__status')?.textContent?.replace(/\s+/g, ' ') ?? '';

        expect(text).toContain('Ждёт:');
        expect(text).toContain('разрешение');
        expect(text).toContain('токен контроллера');
        expect(target.querySelector('.mndw-installed__grant')?.textContent?.trim()).toBe('Выдать');
      } finally {
        void unmount(component);
        await setLocale('en');
      }
    });
  });

  describe('disabled capability switch', () => {
    it('says why and links to Settings → General when the controller token is not usable', async () => {
      const {component, target} = mountInstalledPluginList({
        capabilityVisible: true,
        capabilityAvailable: false,
        items: [plugin({capabilities: ['persistent-rci-session:write']})],
      });

      await expandRows(target);

      const note = target.querySelector('.mndw-installed__capability-note');

      expect(note?.textContent).toContain('Needs a working controller token');
      expect(note?.querySelector('a')?.getAttribute('href')).toBe('/settings/general');

      void unmount(component);
    });

    it.each(
      [
        ['available', {capabilityAvailable: true}, {}],
        ['granted', {capabilityAvailable: false}, {capabilityGrants: {'persistent-rci-session:write': true}}],
      ] as const,
    )('has no note when the switch is usable (%s)', async (_name, props, entry) => {
      const {component, target} = mountInstalledPluginList({
        capabilityVisible: true,
        ...props,
        items: [plugin({capabilities: ['persistent-rci-session:write'], ...entry})],
      });

      await expandRows(target);
      expect(target.querySelector('.mndw-installed__capability-note')).toBeNull();

      void unmount(component);
    });
  });

  describe('one order for every row', () => {
    const service = {review: {kind: 'service'}} as Partial<PluginListEntry>;
    const runtimeOf = (state: RuntimeView['state'], extra: Partial<RuntimeView> = {}): RuntimeView =>
      runtimeStatusForTest(state, extra);
    const names = (target: HTMLElement): string[] => shownLabels(target).map((label) => label.split(/\s/)[0] ?? '');

    function mountEntries(
      initial: PluginListEntry[],
    ): {component: ReturnType<typeof mount>; target: HTMLElement; entries: SvelteMap<string, PluginListEntry>} {
      const entries = new SvelteMap<string, PluginListEntry>(initial.map((entry) => [entry.name, entry]));
      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        InstalledPluginList,
        {
          target,
          props: {
            get items() {
              return [...entries.values()];
            },
            confirmingName: null,
            rowStateFor: () => undefined,
            capabilityVisible: false,
            capabilityAvailable: false,
            onEnable: vi.fn(),
            onDisable: vi.fn(),
            onCapabilityChange: vi.fn(),
            onRestart: vi.fn(),
            onDelete: vi.fn(),
            onRequestConfirm: vi.fn(),
            onCancelConfirm: vi.fn(),
            onRefresh: vi.fn(),
            onKeepNotice: vi.fn(),
          },
        },
      );

      flushSync();

      return {component, target, entries};
    }

    it('keeps the name order when a plugin is disabled and enabled again', () => {
      const failed = plugin({
        name: 'bravo',
        label: 'Bravo',
        ...service,
        runtime: runtimeOf('unavailable', {reason: 'failed'}),
      } as Partial<PluginListEntry>);
      const {component, target, entries} = mountEntries([
        plugin({name: 'alpha', label: 'Alpha'}),
        failed,
        plugin({name: 'charlie', label: 'Charlie'}),
      ]);

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Charlie']);

      entries.set('bravo', {...failed, enabled: false});
      flushSync();
      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Charlie']);

      entries.set('bravo', failed);
      flushSync();
      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Charlie']);

      void unmount(component);
    });

    it('keeps the name order when a load failure appears on its own', () => {
      const failing = plugin({name: 'zulu', label: 'Zulu'});

      replacePluginLoadStates([
        plugin({name: 'alpha', label: 'Alpha'}),
        failing,
        plugin({name: 'bravo', label: 'Bravo'}),
      ]);

      const {component, target} = mountEntries([
        plugin({name: 'alpha', label: 'Alpha'}),
        failing,
        plugin({name: 'bravo', label: 'Bravo'}),
      ]);

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zulu']);

      setPluginLoadState('zulu', 'failed', 'error');
      flushSync();

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zulu']);
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('keeps the name order when a version warning appears', () => {
      const {component, target} = mountEntries([
        plugin({name: 'alpha', label: 'Alpha'}),
        plugin({name: 'zulu', label: 'Zulu'}),
        plugin({name: 'bravo', label: 'Bravo'}),
      ]);

      setPluginVersionWarnings('zulu', [{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}]);
      flushSync();

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Zulu']);
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('sorts an unapproved row by its name, not by its approval', () => {
      const {component, target} = mountEntries([
        plugin({name: 'alpha', label: 'Alpha'}),
        plugin({name: 'bravo', label: 'Bravo', approval: 'pending'} as Partial<PluginListEntry>),
        plugin({name: 'charlie', label: 'Charlie'}),
      ]);

      expect(shownLabels(target)).toEqual(['Alpha', 'Bravo', 'Charlie']);
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('shows the Russian name of a disabled plugin from the list, with no catalog request', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await setLocale('ru');

      try {
        const {component, target} = mountEntries([
          translated({name: 'alpha', label: 'Alpha', enabled: false}, 'Alpha', 'Бета'),
          translated({name: 'bravo', label: 'Bravo', enabled: false}, 'Bravo', 'Альфа'),
          translated({name: 'charlie', label: 'Charlie', approval: 'pending', enabled: false}, 'Charlie', 'Гамма'),
        ]);

        expect(shownLabels(target)).toEqual(['Альфа', 'Бета', 'Гамма']);

        search(target, 'гамм');
        expect(shownLabels(target)).toEqual(['Гамма']);

        const pluginRequests = fetchSpy.mock.calls.map(([input]) =>
          input instanceof Request ? input.url : input.toString()
        )
          .filter((url) => url.includes('/user-plugins/') || url.includes('/plugins/'));

        expect(pluginRequests).toEqual([]);

        void unmount(component);
      } finally {
        await setLocale('en');
      }
    });

    it('keeps the translated name and the place of a plugin through enable, while its catalog loads', () => {
      const off = translated({name: 'zulu', label: 'Zeta manifest', enabled: false}, 'Aardvark', 'Трубкозуб');
      const {component, target, entries} = mountEntries([
        translated({name: 'alpha', label: 'Alpha'}, 'Alpha', 'Альфа'),
        off,
        translated({name: 'bravo', label: 'Bravo'}, 'Bravo', 'Браво'),
      ]);

      expect(shownLabels(target)).toEqual(['Aardvark', 'Alpha', 'Bravo']);

      // Enabling gives the running plugin a fresh catalog cell, empty until its catalog arrives.
      entries.set('zulu', {...off, enabled: true});
      replacePluginLoadStates([...entries.values()]);
      setPluginLoadCatalog('zulu', emptyCatalogCell('zulu'));
      flushSync();

      expect(shownLabels(target)).toEqual(['Aardvark', 'Alpha', 'Bravo']);

      setPluginLoadCatalog('zulu', catalogCell('zulu', 'Aardvark'));
      flushSync();

      expect(shownLabels(target)).toEqual(['Aardvark', 'Alpha', 'Bravo']);

      void unmount(component);
    });

    it('keeps a disabled plugin in the current language after a locale switch, and in place when enabled', async () => {
      const on = translated({name: 'mike', label: 'Mike'}, 'Mike', 'Аист');
      const {component, target, entries} = mountEntries([
        translated({name: 'lima', label: 'Lima'}, 'Lima', 'Бобр'),
        on,
        translated({name: 'oscar', label: 'Oscar'}, 'Oscar', 'Волк'),
      ]);

      // The running plugin's cell, left on English once the plugin is disabled and its cell unregistered.
      replacePluginLoadStates([...entries.values()]);
      setPluginLoadCatalog('mike', catalogCell('mike', 'Mike'));
      entries.set('mike', {...on, enabled: false});
      flushSync();

      try {
        await setLocale('ru');
        flushSync();

        expect(shownLabels(target)).toEqual(['Аист', 'Бобр', 'Волк']);

        entries.set('mike', on);
        flushSync();

        expect(shownLabels(target)).toEqual(['Аист', 'Бобр', 'Волк']);
      } finally {
        void unmount(component);
        await setLocale('en');
      }
    });

    it('keeps a pending plugin in place and named when it is approved and enabled', () => {
      const pending = translated(
        {name: 'mike', label: 'Zz manifest', approval: 'pending', enabled: false},
        'Mike',
        'Майк',
      );
      const {component, target, entries} = mountEntries([
        translated({name: 'lima', label: 'Lima'}, 'Lima', 'Лима'),
        pending,
        translated({name: 'november', label: 'November'}, 'November', 'Ноябрь'),
      ]);

      expect(shownLabels(target)).toEqual(['Lima', 'Mike', 'November']);
      expect(filterCounts(target).attention).toBe('1');

      entries.set('mike', {...pending, approval: 'approved', enabled: true});
      replacePluginLoadStates([...entries.values()]);
      setPluginLoadCatalog('mike', emptyCatalogCell('mike'));
      flushSync();

      expect(shownLabels(target)).toEqual(['Lima', 'Mike', 'November']);
      expect(filterCounts(target).attention).toBe('0');

      void unmount(component);
    });

    it('keeps the full list order in every state filter', () => {
      const {component, target} = mountEntries([
        plugin({name: 'alpha', label: 'Alpha'}),
        plugin({name: 'bravo', label: 'Bravo', enabled: false}),
        plugin({name: 'charlie', label: 'Charlie'}),
        plugin({name: 'zulu', label: 'Zulu'}),
      ]);

      setPluginVersionWarnings('zulu', [{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}]);
      flushSync();

      expect(names(target)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Zulu']);

      chooseState(target, 'enabled');
      expect(names(target)).toEqual(['Alpha', 'Charlie', 'Zulu']);

      chooseState(target, 'disabled');
      expect(names(target)).toEqual(['Bravo']);

      chooseState(target, 'attention');
      expect(names(target)).toEqual(['Zulu']);

      chooseState(target, 'all');
      expect(names(target)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Zulu']);

      void unmount(component);
    });
  });

  describe('stable order', () => {
    it('counts a row with an action error as needing attention without moving it', () => {
      const rows = new SvelteMap<string, PluginRowState>();
      const {component, target} = mountInstalledPluginList({
        items: [plugin({name: 'alpha', label: 'Alpha'}), plugin({name: 'zulu', label: 'Zulu'})],
        rowStateFor: (name) => rows.get(name),
      });

      rows.set('zulu', {state: 'error', message: 'Disable failed'});
      flushSync();

      expect(shownLabels(target)).toEqual(['Alpha', 'Zulu']);
      expect(filterCounts(target).attention).toBe('1');

      void unmount(component);
    });

    it('keeps focus on the switch of a row after its action fails', () => {
      const rows = new SvelteMap<string, PluginRowState>();
      const {component, target} = mountInstalledPluginList({
        items: [plugin({name: 'alpha', label: 'Alpha'}), plugin({name: 'zulu', label: 'Zulu'})],
        rowStateFor: (name) => rows.get(name),
      });
      const toggle = rowFor(target, 'zulu')?.querySelector<HTMLElement>('.mndw-installed__toggle');

      toggle?.focus();
      rows.set('zulu', {state: 'error', message: 'Disable failed'});
      flushSync();

      expect(document.activeElement).toBe(toggle);

      void unmount(component);
    });
  });

  describe('why the backend stopped', () => {
    const failed = (extra: Partial<NonNullable<PluginListEntry['runtime']>> = {}): Partial<PluginListEntry> => ({
      review: {kind: 'service'},
      runtime: {state: 'unavailable', reason: 'failed', restartCount: 2, consecutiveFailures: 3, ...extra},
    } as Partial<PluginListEntry>);

    const details = (target: HTMLElement): MndwAccordionItem | null =>
      target.querySelector<MndwAccordionItem>('.mndw-installed__stderr mndw-accordion-item');

    it('puts the recent stderr in a closed accordion block under the backend line', async () => {
      const {component, target} = mountInstalledPluginList({
        items: [plugin(failed({lastExit: 'exit status 1', lastError: 'bind failed', recentStderr: ['boom', 'bang']}))],
      });

      await expandRows(target);

      const stderr = details(target);

      await stderr?.updateComplete;

      const text = rowFor(target, 'network-tools')?.querySelector('.mndw-installed__details')?.textContent ?? '';

      expect(text).toContain('Last exit: exit status 1');
      expect(text).not.toContain('Last error');
      expect(rowFor(target, 'network-tools')?.textContent).toContain('Error: bind failed');
      expect(text).not.toContain('Next attempt');
      expect(stderr?.open).toBe(false);
      expect(stderr?.headingLevel).toBe(5);
      expect(stderr?.shadowRoot?.querySelector('[part="heading"]')?.getAttribute('aria-level')).toBe('5');
      expect(stderr?.querySelector('[slot="title"]')?.textContent?.trim()).toBe('Recent error output');
      expect(stderr?.querySelector('pre')?.textContent).toBe('boom\nbang');

      stderr?.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]')?.click();

      expect(stderr?.open).toBe(true);

      void unmount(component);
    });

    it.each([
      {
        locale: 'en',
        time: '2:05:09 PM',
        exit: 'Last exit: exit status 2',
        error: 'Last error: no port',
        next: 'Next attempt at',
      },
      {
        locale: 'ru',
        time: '14:05:09',
        exit: 'Последнее завершение: exit status 2',
        error: 'Последняя ошибка: no port',
        next: 'Следующая попытка в',
      },
    ])('formats the next attempt in $locale', async ({locale, time, exit, error, next}) => {
      await setLocale(locale);

      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({
            review: {kind: 'service'},
            runtime: {
              state: 'unavailable',
              reason: 'backoff',
              restartCount: 1,
              consecutiveFailures: 1,
              lastExit: 'exit status 2',
              lastError: 'no port',
              nextAttemptAt: new Date(2026, 11, 7, 14, 5, 9).toISOString(),
            },
          } as Partial<PluginListEntry>),
        ],
      });

      try {
        await expandRows(target);

        const text = rowFor(target, 'network-tools')?.querySelector('.mndw-installed__details')?.textContent ?? '';

        expect(text).toContain(`${next} ${time}`);
        expect(text).toContain(exit);
        expect(text).toContain(error);
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });

    it('renders nothing extra for a ready backend or a failure without details', async () => {
      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({
            name: 'ready',
            review: {kind: 'service'},
            runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0, lastExit: 'old', recentStderr: ['x']},
          } as Partial<PluginListEntry>),
          plugin({name: 'bare', ...failed()}),
          plugin({name: 'empty-exit', ...failed({lastExit: ''})}),
        ],
      });

      await expandRows(target);

      expect(target.textContent).not.toContain('Last exit');
      expect(target.textContent).not.toContain('Recent error output');
      expect(target.querySelector('.mndw-installed__stop')).toBeNull();

      void unmount(component);
    });
  });

  describe('plugin type tags', () => {
    it.each([
      {locale: 'en', expected: 'Page + widget'},
      {locale: 'ru', expected: 'Страница + виджет'},
    ])('labels a page with a dashboard tile in $locale', async ({locale, expected}) => {
      await setLocale(locale);

      const {component, target} = mountInstalledPluginList({
        items: [
          plugin({
            name: 'page-with-tile',
            type: 'page',
            route: '/tools',
            size: undefined,
            widget: {size: {w: 3, h: 2}},
          } as Partial<PluginListEntry>),
        ],
      });
      const tag = rowFor(target, 'page-with-tile')?.querySelector('.mndw-installed__type');

      try {
        expect(tag?.querySelector<HTMLElement & {name: string}>('mndw-icon')?.name).toBe('app-window');
        expect(tag?.textContent?.trim()).toBe(expected);
      } finally {
        await unmount(component);
        await setLocale('en');
      }
    });

    it('tell a widget from a page by the icon in front of the text, not by the tag style', () => {
      const {component, target} = mountInstalledPluginList({
        items: [plugin({name: 'w', type: 'widget'}), plugin({name: 'p', type: 'page'} as Partial<PluginListEntry>)],
      });
      const widget = rowFor(target, 'w')?.querySelector('.mndw-installed__type');
      const page = rowFor(target, 'p')?.querySelector('.mndw-installed__type');

      expect(widget?.querySelector<HTMLElement & {name: string}>('mndw-icon')?.name).toBe('layout-dashboard');
      expect(page?.querySelector<HTMLElement & {name: string}>('mndw-icon')?.name).toBe('app-window');
      expect(widget?.textContent?.trim()).toBe('Widget');
      expect(page?.textContent?.trim()).toBe('Page');

      void unmount(component);
    });
  });

  describe('repository updates and withdrawn versions', () => {
    const fromRepository = {source: 'registry'} as Partial<PluginListEntry>;
    const withUpdate = (name: string, version = '1.3.0'): PluginListEntry =>
      plugin({name, label: name, ...fromRepository, repositoryUpdate: {version, reviewRequired: false}});
    const withdrawnVersion = (
      over: Partial<PluginListEntry> = {},
      security = false,
    ): PluginListEntry =>
      plugin({
        name: 'bad',
        label: 'Bad',
        version: '2.0.0',
        ...fromRepository,
        withdrawn: {reason: 'Corrupts the saved settings', security},
        ...over,
      });
    const clickIn = (target: HTMLElement, selector: string): void => {
      target.querySelector<HTMLElement>(selector)?.click();
      flushSync();
    };
    const textOf = (target: HTMLElement, selector: string): string =>
      target.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

    function mountLive(
      entries: SvelteMap<string, PluginListEntry>,
      over: Partial<{
        rowStateFor: (name: string) => PluginRowState | undefined;
        onDisable: (name: string) => void;
        onUpdate: (name: string, version: string) => Promise<{error?: string}>;
        onUpdateAll: (plan: UpdateAllPlan) => Promise<void>;
      }> = {},
    ): {component: ReturnType<typeof mount>; target: HTMLElement} {
      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        InstalledPluginList,
        {
          target,
          props: {
            get items() {
              return [...entries.values()];
            },
            confirmingName: null,
            rowStateFor: () => undefined,
            capabilityVisible: false,
            capabilityAvailable: false,
            onEnable: vi.fn(),
            onDisable: vi.fn(),
            onCapabilityChange: vi.fn(),
            onRestart: vi.fn(),
            onDelete: vi.fn(),
            onRequestConfirm: vi.fn(),
            onCancelConfirm: vi.fn(),
            onRefresh: vi.fn(),
            onKeepNotice: vi.fn(),
            ...over,
          },
        },
      );

      flushSync();

      return {component, target};
    }

    it('offers "Update to {version}" on a row with a repository update and sends nothing before the click', async () => {
      const onUpdate = vi.fn(() => Promise.resolve({}));
      const {component, target} = mountInstalledPluginList({
        items: [withUpdate('alpha'), plugin({name: 'plain', label: 'Plain'})],
        onUpdate,
      });

      expect(rowFor(target, 'plain')?.querySelector('.mndw-installed__update')).toBeNull();
      expect(textOf(target, '[data-plugin="alpha"] .mndw-installed__update')).toBe('Update to 1.3.0');
      expect(onUpdate).not.toHaveBeenCalled();

      clickIn(target, '[data-plugin="alpha"] .mndw-installed__update');
      await tick();

      expect(onUpdate).toHaveBeenCalledExactlyOnceWith('alpha', '1.3.0');

      void unmount(component);
    });

    it('shows why an update failed under its row', async () => {
      const {component, target} = mountInstalledPluginList({
        items: [withUpdate('alpha')],
        onUpdate: () => Promise.resolve({error: 'The repository is unreachable'}),
      });

      clickIn(target, '.mndw-installed__update');
      await tick();
      await tick();

      expect(textOf(target, '.mndw-installed__update-error')).toBe('The repository is unreachable');

      void unmount(component);
    });

    it('drops an update failure once the row offers another update or the new version is installed', async () => {
      const entries = new SvelteMap<string, PluginListEntry>([['alpha', withUpdate('alpha')]]);
      const {component, target} = mountLive(
        entries,
        {
          onUpdate: () => Promise.resolve({error: 'The repository is unreachable'}),
        },
      );

      clickIn(target, '.mndw-installed__update');
      await tick();
      await tick();
      expect(textOf(target, '.mndw-installed__update-error')).toBe('The repository is unreachable');

      entries.set('alpha', withUpdate('alpha', '1.4.0'));
      flushSync();
      expect(target.querySelector('.mndw-installed__update-error')).toBeNull();
      expect(textOf(target, '.mndw-installed__update')).toBe('Update to 1.4.0');

      clickIn(target, '.mndw-installed__update');
      await tick();
      await tick();
      expect(textOf(target, '.mndw-installed__update-error')).toBe('The repository is unreachable');

      entries.set('alpha', plugin({name: 'alpha', label: 'alpha', ...fromRepository, version: '1.4.0'}));
      flushSync();
      expect(target.querySelector('.mndw-installed__update')).toBeNull();
      expect(target.querySelector('.mndw-installed__update-error')).toBeNull();

      void unmount(component);
    });

    it('turns the update button off while another install runs', async () => {
      const onUpdate = vi.fn(() => Promise.resolve({}));
      const {component, target} = mountInstalledPluginList({items: [withUpdate('alpha')], onUpdate, installBusy: true});

      expect(target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__update')?.disabled).toBe(true);

      clickIn(target, '.mndw-installed__update');
      await tick();

      expect(onUpdate).not.toHaveBeenCalled();

      void unmount(component);
    });

    it('counts the rows with an update and shows nothing at zero', async () => {
      const {component, target} = mountInstalledPluginList({
        items: [withUpdate('alpha'), withUpdate('bravo', '2.0.0'), plugin({name: 'plain', label: 'Plain'})],
      });

      expect(textOf(target, '.mndw-installed__updates')).toBe('2 updates available');

      await setLocale('ru');
      flushSync();

      expect(textOf(target, '.mndw-installed__updates')).toBe('Доступно 2 обновления');

      await setLocale('en');
      await unmount(component);

      const one = mountInstalledPluginList({items: [withUpdate('alpha')]});

      expect(textOf(one.target, '.mndw-installed__updates')).toBe('1 update available');
      void unmount(one.component);

      const none = mountInstalledPluginList({items: [plugin({name: 'plain', label: 'Plain'}), withdrawnVersion()]});

      expect(none.target.querySelector('.mndw-installed__updates')).toBeNull();

      void unmount(none.component);
    });

    it.each([
      [false, 'Version 2.0.0 was withdrawn from the repository: Corrupts the saved settings'],
      [true, 'Version 2.0.0 was withdrawn for a security reason: Corrupts the saved settings'],
    ])('says why a withdrawn version was withdrawn (security: %s)', (security, expected) => {
      const {component, target} = mountInstalledPluginList({items: [withdrawnVersion({}, security)]});

      expect(textOf(target, '.mndw-installed__withdrawn-reason')).toBe(expected);

      void unmount(component);
    });

    it('offers Update only with a newer version and Disable only while enabled, and acts only on a click', () => {
      const onUpdate = vi.fn(() => Promise.resolve({}));
      const onDisable = vi.fn();
      const newer = {repositoryUpdate: {version: '2.0.1', reviewRequired: false}};
      const buttons = (name: string, items: PluginListEntry[]) => {
        const {component, target} = mountInstalledPluginList({items, onUpdate, onDisable});
        const row = rowFor(target, name);
        const found = {
          hint: textOf(target, '.mndw-installed__withdrawn-hint'),
          update: row?.querySelector('.mndw-installed__update') !== null,
          disable: row?.querySelector('.mndw-installed__withdrawn-disable') !== null,
        };

        void unmount(component);

        return found;
      };

      expect(buttons('bad', [withdrawnVersion(newer)])).toEqual({
        hint: 'Update to a newer version or disable the plugin.',
        update: true,
        disable: true,
      });
      expect(buttons('bad', [withdrawnVersion()])).toEqual({
        hint: 'There is no newer version yet. You can disable the plugin.',
        update: false,
        disable: true,
      });
      expect(buttons('bad', [withdrawnVersion({...newer, enabled: false})])).toMatchObject({
        update: true,
        disable: false,
      });
      expect(onUpdate).not.toHaveBeenCalled();
      expect(onDisable).not.toHaveBeenCalled();

      const {component, target} = mountInstalledPluginList({items: [withdrawnVersion()], onDisable});

      clickIn(target, '.mndw-installed__withdrawn-disable');

      expect(onDisable).toHaveBeenCalledExactlyOnceWith('bad');

      void unmount(component);
    });

    it('moves focus from Disable to the row trigger once the withdrawn plugin is off, and back to Disable on failure', async () => {
      const entries = new SvelteMap<string, PluginListEntry>([['bad', withdrawnVersion()]]);
      const rows = new SvelteMap<string, PluginRowState>();
      const onDisable = vi.fn();
      const {component, target} = mountLive(
        entries,
        {
          rowStateFor: (name) => rows.get(name),
          onDisable,
        },
      );
      const disable = (): (HTMLElement & {disabled: boolean}) | null =>
        target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__withdrawn-disable');

      disable()?.focus();
      disable()?.click();
      expect(onDisable).toHaveBeenCalledExactlyOnceWith('bad');

      rows.set('bad', {state: 'working', message: ''});
      flushSync();
      expect(disable()?.disabled).toBe(true);

      rows.set('bad', {state: 'error', message: 'Disable failed'});
      flushSync();
      await vi.waitFor(() => expect(document.activeElement).toBe(disable()));

      rows.delete('bad');
      flushSync();
      disable()?.click();
      rows.set('bad', {state: 'working', message: ''});
      flushSync();
      rows.delete('bad');
      flushSync();
      entries.set('bad', withdrawnVersion({enabled: false}));
      flushSync();

      expect(disable()).toBeNull();
      await vi.waitFor(async () => {
        expect(await triggerFocused(rowFor(target, 'bad'))).toBe(true);
      });

      void unmount(component);

      const other = new SvelteMap<string, PluginListEntry>([['bad', withdrawnVersion()]]);
      const second = mountLive(other);
      const toggle = second.target.querySelector<HTMLElement>('.mndw-installed__toggle');

      toggle?.focus();
      clickIn(second.target, '.mndw-installed__withdrawn-disable');
      other.set('bad', withdrawnVersion({enabled: false}));
      flushSync();

      expect(await triggerFocused(rowFor(second.target, 'bad'))).toBe(false);
      expect(document.activeElement).toBe(toggle);

      void unmount(second.component);
    });

    it('counts a withdrawn version as needing attention', () => {
      const {component, target} = mountInstalledPluginList({items: [withdrawnVersion(), withUpdate('alpha')]});

      expect(filterCounts(target).attention).toBe('1');

      chooseState(target, 'attention');

      expect(shownLabels(target)).toEqual(['Bad']);

      void unmount(component);
    });

    describe('"Update all"', () => {
      const offered = (name: string, reviewRequired = false): PluginListEntry =>
        plugin({name, label: name, ...fromRepository, repositoryUpdate: {version: '1.3.0', reviewRequired}});
      const button = (target: HTMLElement): (HTMLElement & {disabled: boolean}) | null =>
        target.querySelector('.mndw-installed__update-all');

      it('sits next to the count and offers one confirmation for the plain updates only', async () => {
        const onUpdateAll = vi.fn(() => Promise.resolve());
        const {component, target} = mountInstalledPluginList({
          items: [
            offered('bravo'),
            offered('alpha'),
            offered('charlie', true),
            plugin({name: 'plain', label: 'Plain'}),
          ],
          onUpdateAll,
        });
        const bar = target.querySelector('.mndw-installed__updates-bar');

        expect(Array.from(bar?.children ?? []).map((child) => child.classList[0])).toEqual([
          'mndw-installed__updates',
          'mndw-installed__update-all',
        ]);
        expect(textOf(target, '.mndw-installed__update-all')).toBe('Update all');
        expect(onUpdateAll).not.toHaveBeenCalled();

        clickIn(target, '.mndw-installed__update-all');
        await tick();

        expect(onUpdateAll).toHaveBeenCalledExactlyOnceWith({
          plain: [
            {name: 'alpha', label: 'alpha', from: '1.0.0', to: '1.3.0'},
            {name: 'bravo', label: 'bravo', from: '1.0.0', to: '1.3.0'},
          ],
          review: [{name: 'charlie', label: 'charlie', from: '1.0.0', to: '1.3.0'}],
        });

        await setLocale('ru');
        flushSync();
        expect(textOf(target, '.mndw-installed__update-all')).toBe('Обновить все');

        await setLocale('en');
        void unmount(component);
      });

      it.each([
        ['one plain update alone', [offered('alpha')]],
        ['one plain update beside updates that need a review', [
          offered('alpha'),
          offered('bravo', true),
          offered('charlie', true),
        ]],
        ['only updates that need a review', [offered('alpha', true), offered('bravo', true)]],
        ['no update', [plugin({name: 'plain', label: 'Plain'})]],
        [
          'a plain update that is already staged',
          [offered('alpha'), withPendingUpdate(offered('bravo'))],
        ],
      ])('shows no button for %s', (_title, items) => {
        const {component, target} = mountInstalledPluginList({items});

        expect(button(target)).toBeNull();

        void unmount(component);
      });

      it('is off while an install runs, and a click then does nothing', async () => {
        const onUpdateAll = vi.fn(() => Promise.resolve());
        const {component, target} = mountInstalledPluginList({
          items: [offered('alpha'), offered('bravo')],
          installBusy: true,
          onUpdateAll,
        });

        expect(button(target)?.disabled).toBe(true);

        clickIn(target, '.mndw-installed__update-all');
        await tick();

        expect(onUpdateAll).not.toHaveBeenCalled();

        void unmount(component);
      });

      it.each([
        ['the count while updates remain', ['alpha', 'bravo', 'charlie'], '.mndw-installed__updates'],
        ['the title when none remain', ['alpha', 'bravo'], '#mndw-installed-title'],
      ])('hands focus to %s once the button is gone', async (_title, names, expected) => {
        const entries = new SvelteMap<string, PluginListEntry>(names.map((name) => [name, offered(name)]));
        const onUpdateAll = vi.fn(() => {
          for (const name of ['alpha', 'bravo']) {
            entries.set(name, plugin({name, label: name, ...fromRepository, version: '1.3.0'}));
          }

          return Promise.resolve();
        });
        const {component, target} = mountLive(entries, {onUpdateAll});

        button(target)?.focus();
        clickIn(target, '.mndw-installed__update-all');

        await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector(expected)));
        expect(button(target)).toBeNull();

        void unmount(component);
      });
    });
  });
});
