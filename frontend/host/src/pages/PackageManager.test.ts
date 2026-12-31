// @vitest-environment happy-dom
import {MNDW_TAB_CHANGE_EVENT, defineMndwUi} from '@mndw/ui';
import {flushSync, mount, tick, unmount} from 'svelte';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {type PackageEntry, type PackageList} from '../services/opkg-client.js';
import {createTestLocaleController} from '../testing/test-locale.js';
import {packageManagerPath} from './opkg/package-manager-route.js';

const mockList = vi.fn<(...args: unknown[]) => Promise<PackageList>>();
const mockUpdate = vi.fn<(...args: unknown[]) => Promise<{message: string}>>();
const mockInstall = vi.fn<(...args: unknown[]) => Promise<{message: string}>>();
const mockRemove = vi.fn<(...args: unknown[]) => Promise<{message: string}>>();
const mockUpgrade = vi.fn<(...args: unknown[]) => Promise<{message: string}>>();
const mockInfo = vi.hoisted(() => vi.fn());
const MockOpkgError = vi.hoisted(() => class extends Error {});

vi.mock('../services/opkg-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/opkg-client.js')>();

  return {
    ...actual,
    OpkgError: MockOpkgError,
    createOpkgClient: () => ({
      list: mockList,
      info: mockInfo,
      update: mockUpdate,
      install: mockInstall,
      remove: mockRemove,
      upgrade: mockUpgrade,
    }),
  };
});

import PackageManager from './opkg/PackageManager.svelte';

const {context, services: hostServices, setLocale} = createTestLocaleController();
const toast = hostServices.toast;

type MndwCheckboxHost = HTMLElement & {
  checked: boolean;
  indeterminate: boolean;
  updateComplete: Promise<unknown>;
};

function tableRoot(host: HTMLElement): ShadowRoot {
  const table = host.querySelector('mndw-table');

  if (table?.shadowRoot === null || table?.shadowRoot === undefined) {
    throw new Error('expected package table shadow root');
  }

  return table.shadowRoot;
}

describe('PackageManager', () => {
  let host: HTMLElement;

  beforeAll(() => {
    defineMndwUi();
  });

  beforeEach(() => {
    host = document.createElement('div');

    document.body.appendChild(host);
  });

  afterEach(() => {
    vi.clearAllMocks();
    toast.clear();
    host.remove();
  });

  it('shows an empty catalog as an informational state', async () => {
    mockList.mockResolvedValue({packages: [], metadataUpdatedAt: null});

    const app = mount(PackageManager, {target: host, context});

    flushSync();
    await vi.waitFor(() => expect(host.querySelector('mndw-empty-state')).not.toBeNull());

    const emptyState = host.querySelector('mndw-empty-state');

    await emptyState?.updateComplete;
    expect(emptyState?.shadowRoot?.querySelector('[part="title"]')?.textContent).toContain('No packages found');
    await unmount(app);
  });

  it('keeps the shared page heading while package labels follow locale', async () => {
    mockList.mockResolvedValue({packages: [], metadataUpdatedAt: null});

    const app = mount(PackageManager, {target: host, context});

    try {
      flushSync();
      await vi.waitFor(() => expect(host.querySelector('mndw-empty-state')).not.toBeNull());

      const emptyState = host.querySelector('mndw-empty-state');

      await emptyState?.updateComplete;
      expect(emptyState?.shadowRoot?.querySelector('[part="title"]')?.textContent).toContain('No packages found');
      await setLocale('ru');
      flushSync();
      await emptyState?.updateComplete;
      expect(emptyState?.shadowRoot?.querySelector('[part="title"]')?.textContent).toContain('Пакеты не найдены');
      expect(host.querySelectorAll('h1')).toHaveLength(1);
      expect(host.querySelector('.mndw-page-frame__header h1')?.textContent).toBe('Entware');
      expect(host.querySelector('.package-manager h1')).toBeNull();
    } finally {
      await unmount(app);
      await setLocale('en');
    }
  });

  it('shows a load error for a rejected list', async () => {
    mockList.mockRejectedValue(new Error('offline'));

    const app = mount(PackageManager, {target: host, context});

    flushSync();
    await vi.waitFor(() => {
      flushSync();
      expect(host.textContent).toContain('Failed to load packages');
    });

    expect(host.textContent).toContain('Failed to load packages');
    await unmount(app);
  });

  it('surfaces action feedback as a toast after reloading the list', async () => {
    mockList.mockResolvedValue({packages: [], metadataUpdatedAt: null});
    mockUpdate.mockResolvedValue({message: 'Package metadata refreshed'});

    const app = mount(PackageManager, {target: host, context});

    flushSync();
    await vi.waitFor(() => expect(host.querySelector('mndw-empty-state')).not.toBeNull());

    const emptyState = host.querySelector('mndw-empty-state');

    await emptyState?.updateComplete;
    expect(emptyState?.shadowRoot?.querySelector('[part="title"]')?.textContent).toContain('No packages found');

    const refreshButton = [...host.querySelectorAll('mndw-button')].find((button) =>
      button.textContent?.trim() === 'Check for updates'
    );

    refreshButton?.click();
    flushSync();

    // Feedback is delivered via the host toast store (rendered by ToastHost, which is
    // mounted globally in App), not inline in the panel.
    await vi.waitFor(() =>
      expect(toast.toasts.some((entry) => entry.message === 'Package metadata refreshed')).toBe(true)
    );
    await unmount(app);
  });

  it('updates row selection, indeterminate select-all, and filter tabs through UI components', async () => {
    const packages = [
      {
        name: 'installed',
        version: '1.0.0',
        status: 'installed',
        description: 'Installed package',
      },
      {
        name: 'pending',
        version: '1.0.0',
        status: 'available',
        description: 'Pending package',
      },
      {
        name: 'update',
        version: '1.0.0',
        newVersion: '2.0.0',
        status: 'update_available',
        description: 'Update package',
      },
    ] satisfies PackageEntry[];

    mockList.mockResolvedValue({packages, metadataUpdatedAt: null});

    const app = mount(PackageManager, {target: host, context});

    flushSync();

    await vi.waitFor(() => expect(host.textContent).toContain('installed'));

    const filterTabs = host.querySelector<HTMLElement & {value: string}>('.filter-row mndw-tabs');

    filterTabs?.dispatchEvent(
      new CustomEvent(
        MNDW_TAB_CHANGE_EVENT,
        {
          detail: {value: 'all'},
        },
      ),
    );
    flushSync();
    await vi.waitFor(() => expect(host.querySelector('.mndw-badge')).not.toBeNull());

    const nameCell = host.querySelector('.package-name');

    expect(nameCell?.textContent).toBe('installed');
    expect(nameCell?.hasAttribute('title')).toBe(false);
    expect(host.querySelector('.mndw-badge--success')?.textContent).toBe('Installed');
    expect(host.querySelector('.mndw-badge--warning')?.textContent).toBe('Update available');

    const availableBadge = [...host.querySelectorAll<HTMLElement>('.mndw-badge')]
      .find((badge) => badge.textContent?.trim() === 'Available');

    expect(availableBadge?.classList.contains('mndw-badge--success')).toBe(false);
    expect(availableBadge?.classList.contains('mndw-badge--warning')).toBe(false);

    expect(tableRoot(host).querySelectorAll('mndw-checkbox')).toHaveLength(4);

    const checkboxes = [...tableRoot(host).querySelectorAll<MndwCheckboxHost>('mndw-checkbox')];
    const selectAll = checkboxes[0];
    const firstRow = checkboxes[1];

    firstRow?.click();
    await firstRow?.updateComplete;
    flushSync();
    await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;

    expect(firstRow?.checked).toBe(true);
    expect(selectAll?.indeterminate).toBe(true);

    selectAll?.click();
    await selectAll?.updateComplete;
    flushSync();
    await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;

    expect(checkboxes.slice(1).every((checkbox) => checkbox.checked)).toBe(true);

    const tabs = host.querySelector<HTMLElement & {value: string}>('.filter-row mndw-tabs');

    tabs?.dispatchEvent(
      new CustomEvent(
        MNDW_TAB_CHANGE_EVENT,
        {
          detail: {value: 'updates'},
        },
      ),
    );
    flushSync();
    await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;

    expect(tabs?.value).toBe('updates');
    expect(tableRoot(host).querySelectorAll('tbody tr')).toHaveLength(1);
    expect(host.textContent).toContain('update');

    await unmount(app);
  });

  it('keeps the Packages tab while the search field handles ArrowLeft and End', async () => {
    const {context: ownContext, services} = createTestLocaleController();
    const router = services.router.create(services.registry);

    await router.navigate(packageManagerPath('packages'));
    mockList.mockResolvedValue({
      packages: [
        {name: 'installed', version: '1.0.0', status: 'installed', description: 'Installed package'},
        {name: 'available', version: '1.0.0', status: 'available', description: 'Available package'},
      ],
      metadataUpdatedAt: null,
    });

    const app = mount(PackageManager, {target: host, context: ownContext});

    try {
      await vi.waitFor(() => expect(host.querySelector('.package-name')).not.toBeNull());

      const searchInput = host.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
        '.filter-row mndw-input',
      );
      const outerTabs = host.querySelector<HTMLElement & {value: string}>('.package-manager > mndw-tabs');

      if (searchInput === null || outerTabs === null) {
        throw new Error('expected package search input and outer tabs');
      }

      await searchInput.updateComplete;

      const innerInput = searchInput.shadowRoot?.querySelector('input');

      if (innerInput === null || innerInput === undefined) {
        throw new Error('expected package search input shadow root');
      }

      const arrowLeft = new KeyboardEvent(
        'keydown',
        {key: 'ArrowLeft', bubbles: true, composed: true, cancelable: true},
      );
      const end = new KeyboardEvent('keydown', {key: 'End', bubbles: true, composed: true, cancelable: true});

      innerInput.dispatchEvent(arrowLeft);
      innerInput.dispatchEvent(end);

      await tick();

      expect(router.route.pathname).toBe(packageManagerPath('packages'));
      expect(outerTabs.value).toBe('packages');
      expect(arrowLeft.defaultPrevented).toBe(false);
      expect(end.defaultPrevented).toBe(false);
    } finally {
      await unmount(app);
      history.replaceState(null, '', '/');
    }
  });

  it('moves only the filter with ArrowLeft on a filter tab', async () => {
    const {context: ownContext, services} = createTestLocaleController();
    const router = services.router.create(services.registry);

    await router.navigate(packageManagerPath('packages'));
    mockList.mockResolvedValue({
      packages: [
        {
          name: 'installed',
          version: '1.0.0',
          status: 'installed',
          description: 'Installed package',
        },
        {
          name: 'available',
          version: '1.0.0',
          status: 'available',
          description: 'Available package',
        },
        {
          name: 'update',
          version: '1.0.0',
          newVersion: '2.0.0',
          status: 'update_available',
          description: 'Update package',
        },
      ],
      metadataUpdatedAt: null,
    });

    const app = mount(PackageManager, {target: host, context: ownContext});

    try {
      await vi.waitFor(() => expect(host.querySelector('.package-name')).not.toBeNull());

      const filterTabs = host.querySelector<HTMLElement & {value: string}>('.filter-row mndw-tabs');
      const allTab = filterTabs?.querySelector<HTMLElement>('mndw-tab#all');
      const installedTab = filterTabs?.querySelector<HTMLElement>('mndw-tab#installed');
      const outerTabs = host.querySelector<HTMLElement & {value: string}>('.package-manager > mndw-tabs');

      if (
        filterTabs === null
        || filterTabs === undefined
        || allTab === null
        || allTab === undefined
        || installedTab === null
        || installedTab === undefined
        || outerTabs === null
      ) {
        throw new Error('expected package filter tabs');
      }

      const arrowLeft = new KeyboardEvent(
        'keydown',
        {key: 'ArrowLeft', bubbles: true, composed: true, cancelable: true},
      );

      installedTab.dispatchEvent(arrowLeft);
      flushSync();

      await vi.waitFor(() => expect(host.querySelector('.mndw-badge')).not.toBeNull());
      expect(filterTabs.value).toBe('all');
      expect(document.activeElement).toBe(allTab);
      expect(router.route.pathname).toBe(packageManagerPath('packages'));
      expect(outerTabs.value).toBe('packages');
    } finally {
      await unmount(app);
      history.replaceState(null, '', '/');
    }
  });

  it('keeps the selection hint visible before a package is selected', async () => {
    const packages = [
      {name: 'installed', version: '1.0.0', status: 'installed', description: 'Installed package'},
    ] satisfies PackageEntry[];

    mockList.mockResolvedValue({packages, metadataUpdatedAt: null});

    const app = mount(PackageManager, {target: host, context});

    flushSync();

    await vi.waitFor(() => expect(host.textContent).toContain('installed'));

    expect(tableRoot(host).querySelectorAll('mndw-checkbox')).toHaveLength(2);

    expect(host.querySelector('.selection-row .selection-hint')).not.toBeNull();

    await unmount(app);
  });

  it('expands a row inline and does not refetch on re-sort or locale change', async () => {
    const packages = [
      {name: 'alpha', version: '1.0.0', status: 'installed', description: 'A'},
      {name: 'beta', version: '2.0.0', status: 'installed', description: 'B'},
    ] satisfies PackageEntry[];
    const info = {
      name: 'alpha',
      version: '1.0.0',
      description: 'Full A',
      status: 'installed',
      dependencies: [],
    } satisfies PackageEntry & {dependencies: string[]};

    mockList.mockResolvedValue({packages, metadataUpdatedAt: null});
    mockInfo.mockResolvedValue(info);

    const app = mount(PackageManager, {target: host, context});

    try {
      flushSync();
      await vi.waitFor(() => expect(host.textContent).toContain('alpha'));

      const dataCell = tableRoot(host).querySelector(
        '[part="row"][data-row-key="alpha"] [part~="cell"]:not([part~="select-cell"]):not([part~="expand-cell"])',
      );

      (dataCell as HTMLElement).click();
      await vi.waitFor(() => {
        flushSync();
        expect(host.textContent).toContain('Full A');
      });
      expect(mockInfo).toHaveBeenCalledTimes(1);

      const sortButton = tableRoot(host).querySelector<HTMLButtonElement>('button[data-sort-column="name"]');

      sortButton?.click();
      flushSync();
      await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;
      expect(host.textContent).toContain('Full A');
      expect(mockInfo).toHaveBeenCalledTimes(1);

      await setLocale('ru');
      flushSync();
      await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;
      expect(tableRoot(host).textContent).toContain('Пакет');
      expect(mockInfo).toHaveBeenCalledTimes(1);
    } finally {
      await unmount(app);
      await setLocale('en');
    }
  });

  it('places the expansion toggle beside the package name column', async () => {
    mockList.mockResolvedValue({
      packages: [{name: 'alpha', version: '1.0.0', status: 'installed', description: 'A'}],
      metadataUpdatedAt: null,
    });

    const app = mount(PackageManager, {target: host, context});

    try {
      flushSync();
      await vi.waitFor(() => expect(host.textContent).toContain('alpha'));

      const headers = [...tableRoot(host).querySelectorAll('[part~="header-cell"]')];

      expect(headers[0]?.getAttribute('part')).toContain('select-cell');
      expect(headers[1]?.textContent).toContain('Package');
      expect(headers[2]?.getAttribute('part')).toContain('expand-cell');
    } finally {
      await unmount(app);
    }
  });

  it('prunes expanded rows when a filter hides them', async () => {
    const packages = [
      {name: 'alpha', version: '1.0.0', status: 'installed', description: 'A'},
      {name: 'beta', version: '2.0.0', status: 'update_available', description: 'B'},
    ] satisfies PackageEntry[];

    mockList.mockResolvedValue({packages, metadataUpdatedAt: null});
    mockInfo.mockResolvedValue({
      name: 'alpha',
      version: '1.0.0',
      description: 'Full A',
      status: 'installed',
      dependencies: [],
    });

    const app = mount(PackageManager, {target: host, context});

    try {
      flushSync();
      await vi.waitFor(() => expect(host.textContent).toContain('alpha'));

      const table = host.querySelector('mndw-table') as HTMLElement & {
        rows: PackageEntry[];
        scrollToRow: (key: string, options?: {align?: 'start' | 'center' | 'end' | 'nearest'}) => boolean;
        updateComplete: Promise<unknown>;
      };

      await table.updateComplete;

      const scrollToRow = vi.spyOn(table, 'scrollToRow');

      scrollToRow.mockClear();

      const firstCell = tableRoot(host).querySelector('[part="row"][data-row-key="alpha"] [part~="cell"]');

      if (firstCell === null) {
        throw new Error('expected first package cell');
      }

      firstCell.dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true}));
      await vi.waitFor(() => expect(host.textContent).toContain('Full A'));

      const tabs = host.querySelector<HTMLElement>('.filter-row mndw-tabs');

      tabs?.dispatchEvent(
        new CustomEvent(
          MNDW_TAB_CHANGE_EVENT,
          {
            detail: {value: 'updates'},
          },
        ),
      );
      flushSync();
      expect(table.rows.map((row) => row.name)).toEqual(['beta']);
      expect(scrollToRow).not.toHaveBeenCalled();
      await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;
      await vi.waitFor(() => expect(scrollToRow).toHaveBeenCalledWith('beta', {align: 'start'}));
      expect(tableRoot(host).querySelector('[part="detail-row"]')).toBeNull();
      expect(mockInfo).toHaveBeenCalledTimes(1);

      tabs?.dispatchEvent(
        new CustomEvent(
          MNDW_TAB_CHANGE_EVENT,
          {
            detail: {value: 'installed'},
          },
        ),
      );
      flushSync();
      await (host.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>}).updateComplete;
      expect(tableRoot(host).querySelector('[part="detail-row"]')).toBeNull();
      expect(mockInfo).toHaveBeenCalledTimes(1);
    } finally {
      await unmount(app);
    }
  });
});
