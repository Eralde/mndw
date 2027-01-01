// @vitest-environment happy-dom
import {MNDW_TAB_CHANGE_EVENT, defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {OpkgError, type PackageEntry, type PackageInfo} from '../../services/opkg-client.js';
import {createHostServices} from '../../host-services.js';
import {createTestLocaleController} from '../../testing/test-locale.js';
import {TestResizeObserver} from './test-resize-observer.js';

const {confirmHost} = vi.hoisted(() => ({confirmHost: vi.fn()}));

vi.mock('../../services/overlay/host-overlay.js', () => ({confirmHost}));

import PackagesPanel from './PackagesPanel.svelte';

const services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});
const toast = services.toast;
const opkgClient = services.opkgClient;
const {context, setLocale} = createTestLocaleController(services);

const referenceTime = new Date('2026-11-16T12:00:00.000Z');

beforeEach(() => {
  TestResizeObserver.reset();
  vi.stubGlobal('ResizeObserver', TestResizeObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
  let complete: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    complete = resolve;
  });

  return {
    promise,
    resolve(value) {
      complete?.(value);
    },
  };
}

function findButton(label: string): (HTMLElement & {disabled: boolean}) | undefined {
  return [...document.querySelectorAll<HTMLElement & {disabled: boolean}>('mndw-button')]
    .find((button) => button.textContent?.trim() === label);
}

/** The visible text of the status row; the hidden copies that reserve its height are no part of it. */
function statusText(root: ParentNode): string | undefined {
  return root.querySelector('.status-row [aria-live]')?.textContent?.trim();
}

/** A narrow panel shows the button as an icon with a name and a hint; a wide one shows the words. */
function expectRefreshButton(root: ParentNode, compact: boolean): void {
  const refresh = root.querySelector('.status-row mndw-button');

  expect(refresh?.getAttribute('aria-label') ?? null).toBe(compact ? 'Check for updates' : null);
  expect(refresh?.textContent?.trim()).toBe(compact ? '' : 'Check for updates');
}

function selectPackages(root: ParentNode, names: string[]): void {
  root.querySelector('mndw-table')?.dispatchEvent(
    new CustomEvent('mndwselectionchange', {bubbles: true, detail: {selected: names}}),
  );
  flushSync();
}

function variantOf(button: HTMLElement | undefined): string | undefined {
  return (button as (HTMLElement & {variant?: string}) | undefined)?.variant;
}

/** What a screen reader gets from the selection row: one polite status, and no copy of the count or the hint. */
function selectionStatus(root: ParentNode): string | undefined {
  return root.querySelector('.selection-row [role="status"]')?.textContent?.trim();
}

function showAllPackagesTab(host: HTMLElement): void {
  host.querySelector('mndw-tabs')?.dispatchEvent(
    new CustomEvent(MNDW_TAB_CHANGE_EVENT, {detail: {value: 'all'}}),
  );
  flushSync();
}

describe('PackagesPanel metadata age', () => {
  let host: HTMLElement;

  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    host.remove();

    document.body.innerHTML = '';

    await setLocale('en');
  });

  it.each([
    {locale: 'en', ageMs: 0, expected: 'Package list updated just now'},
    {locale: 'en', ageMs: 5 * 60_000, expected: 'Package list updated 5 minutes ago'},
    {locale: 'en', ageMs: 3 * 60 * 60_000, expected: 'Package list updated 3 hours ago'},
    {locale: 'en', ageMs: 3 * 24 * 60 * 60_000, expected: 'Package list updated 3 days ago'},
    {locale: 'ru', ageMs: 0, expected: 'Список пакетов обновлён только что'},
    {locale: 'ru', ageMs: 5 * 60_000, expected: 'Список пакетов обновлён 5 минут назад'},
    {locale: 'ru', ageMs: 3 * 60 * 60_000, expected: 'Список пакетов обновлён 3 часа назад'},
    {locale: 'ru', ageMs: 3 * 24 * 60 * 60_000, expected: 'Список пакетов обновлён 3 дня назад'},
  ])('formats metadata age in $locale at $ageMs ms', async ({locale, ageMs, expected}) => {
    await setLocale(locale);

    const metadataUpdatedAt = new Date(referenceTime.getTime() - ageMs).toISOString();

    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [],
      metadataUpdatedAt,
    });

    host = document.createElement('div');

    document.body.appendChild(host);

    const component = mount(
      PackagesPanel,
      {
        target: host,
        context,
        props: {now: () => new Date(referenceTime)},
      },
    );

    try {
      flushSync();
      await vi.waitFor(() => {
        flushSync();
        expect(statusText(host)).toBe(expected);
      });
    } finally {
      await unmount(component);
    }
  });
});

describe('PackagesPanel controls', () => {
  let host: HTMLElement;
  let component: ReturnType<typeof mount> | undefined;

  beforeAll(() => {
    defineMndwUi();
  });

  beforeEach(() => {
    toast.clear();
  });

  afterEach(async () => {
    if (component !== undefined) {
      await unmount(component);

      component = undefined;
    }

    confirmHost.mockReset();
    toast.clear();
    vi.restoreAllMocks();
    host?.remove();

    document.body.innerHTML = '';

    await setLocale('en');
  });

  function renderPanel(): void {
    host = document.createElement('div');

    document.body.appendChild(host);

    component = mount(
      PackagesPanel,
      {
        target: host,
        context,
        props: {now: () => new Date(referenceTime)},
      },
    );

    flushSync();
  }

  it('renders status and filter rows with an accessible search name and no Update all action', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{name: 'curl', version: '1', description: '', status: 'update_available'}],
      metadataUpdatedAt: null,
    });

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const statusRow = host.querySelector('.status-row');
    const filterRow = host.querySelector('.filter-row');
    const tabs = filterRow?.querySelector('mndw-tabs');
    const icon = statusRow?.querySelector('mndw-icon');
    const refresh = findButton('Check for updates');
    const searchField = host.querySelector<HTMLElement & {label: string; updateComplete: Promise<unknown>}>(
      '.filter-row mndw-field',
    );
    const search = host.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
      '.filter-row mndw-input[type="search"]',
    );
    const packagePanel = host.querySelector('.packages-panel');

    if (statusRow === null || filterRow === null || packagePanel === null) {
      throw new Error('Expected package toolbar rows');
    }

    const packagePanelRows = [...packagePanel.children];

    expect(statusRow?.firstElementChild).toBe(icon);
    expect(statusRow?.getAttribute('role')).toBeNull();
    expect(statusRow?.getAttribute('data-state')).toBe('never');
    expect(statusText(host)).toBe('The package list has not been updated yet');
    // The other texts of the row only reserve its height and are not for a screen reader.
    expect(statusRow?.querySelectorAll('.status-texts > :not([aria-hidden="true"])')).toHaveLength(1);
    expect(icon?.getAttribute('name')).toBe('circle-alert');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(statusRow?.contains(refresh ?? null)).toBe(true);
    expect(host.textContent).not.toContain('Reload');
    expect(filterRow?.firstElementChild).toBe(tabs);
    expect(tabs?.nextElementSibling).toBe(searchField);
    expect(packagePanelRows.indexOf(statusRow)).toBeLessThan(packagePanelRows.indexOf(filterRow));
    expect(findButton('Update all (1)')).toBeUndefined();
    expect(searchField).not.toBeNull();
    expect(search).not.toBeNull();
    await searchField?.updateComplete;
    expect(searchField?.label).toBe('Search name or description');
    expect(searchField?.querySelector('label')?.hidden).toBe(true);
    await search?.updateComplete;
    expect(search?.getAttribute('aria-label')).toBe('Search name or description');
    expect(search?.shadowRoot?.querySelector('input')?.getAttribute('aria-label'))
      .toBe('Search name or description');
  });

  it('shows a fresh list in the quiet state with an info icon', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{name: 'curl', version: '1', description: '', status: 'installed'}],
      metadataUpdatedAt: referenceTime.toISOString(),
    });

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const statusRow = host.querySelector('.status-row');

    expect(statusRow?.getAttribute('data-state')).toBe('fresh');
    expect(statusText(host)).toBe('Package list updated just now');
    expect(statusRow?.querySelector('mndw-icon')?.getAttribute('name')).toBe('info');
    expect(statusRow?.querySelector('mndw-icon')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('localizes the never-refreshed warning in Russian', async () => {
    await setLocale('ru');
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{name: 'curl', version: '1', description: '', status: 'installed'}],
      metadataUpdatedAt: null,
    });

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    expect(host.querySelector('.status-row')?.getAttribute('data-state')).toBe('never');
    expect(statusText(host)).toBe('Список пакетов ещё не обновлялся');
  });

  it('shows a stale list in the warning state with a warning icon', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{name: 'curl', version: '1', description: '', status: 'installed'}],
      metadataUpdatedAt: new Date(referenceTime.getTime() - 2 * 60 * 60_000).toISOString(),
    });

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const statusRow = host.querySelector('.status-row');

    expect(statusRow?.getAttribute('data-state')).toBe('old');
    expect(statusRow?.querySelector('mndw-icon')?.getAttribute('name')).toBe('circle-alert');
    expect(statusRow?.querySelector('mndw-icon')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps the selection row in place and switches between its hint and actions', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{name: 'curl', version: '1', description: '', status: 'installed'}],
      metadataUpdatedAt: null,
    });

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const selectionRow = host.querySelector('.selection-row');
    const table = host.querySelector('mndw-table');

    expect(selectionRow).not.toBeNull();
    expect(selectionRow?.textContent).toContain('Select packages to install, update or remove them together');
    expect(selectionRow?.querySelector('mndw-button')).toBeNull();

    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwselectionchange',
        {
          bubbles: true,
          detail: {selected: ['curl']},
        },
      ),
    );
    flushSync();

    expect(host.querySelector('.selection-row')).toBe(selectionRow);
    expect(selectionRow?.textContent).toContain('Selected: 1');
    expect(selectionRow?.textContent).toContain('Remove (1)');
    expect(selectionRow?.textContent).toContain('Clear selection');
    expect(host.querySelector('mndw-table')).toBe(table);

    findButton('Clear selection')?.click();
    flushSync();

    expect(host.querySelector('.selection-row')).toBe(selectionRow);
    expect(selectionRow?.textContent).toContain('Select packages to install, update or remove them together');
    expect(host.querySelector('mndw-table')).toBe(table);
  });

  it('keeps the table mounted and exposes the busy row during a single action', async () => {
    const pkg: PackageEntry = {
      name: 'curl',
      version: '1',
      description: 'Command line transfer tool',
      status: 'update_available',
    };
    const operation = deferred<{message: string; packages: string[]}>();
    const list = vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [pkg],
      metadataUpdatedAt: null,
    });
    const upgrade = vi.spyOn(opkgClient, 'upgrade').mockReturnValue(operation.promise);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const table = host.querySelector('mndw-table') as
      | (HTMLElement & {
        rows: Array<PackageEntry & {busyAction?: string; actionsDisabled: boolean}>;
        scrollToRow: (key: string, options?: {align?: 'start' | 'center' | 'end' | 'nearest'}) => boolean;
      })
      | null;

    if (table === null) {
      throw new Error('Expected package table');
    }

    await vi.waitFor(() => expect(table.rows).toHaveLength(1));

    const scrollToRow = vi.spyOn(table, 'scrollToRow');
    const update = findButton('Update');

    update?.click();

    await vi.waitFor(() => expect(upgrade).toHaveBeenCalledWith(['curl']));
    flushSync();

    expect(host.querySelector('mndw-table')).toBe(table);
    expect(table?.rows[0]?.busyAction).toBe('upgrade');
    await vi.waitFor(() => {
      expect(host.querySelector('[slot^="mc-"] [role="status"]')?.textContent).toContain('Updating…');
    });
    operation.resolve({message: 'Updated', packages: ['curl']});
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(table?.rows[0]?.busyAction).toBeUndefined());
    expect(scrollToRow).not.toHaveBeenCalled();
    expect(toast.toasts.map((item) => item.message)).not.toContain('1 packages loaded');
  });

  it('keeps the table mounted and marks selected rows busy during a bulk action', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'available'};
    const otherPkg: PackageEntry = {name: 'vim', version: '1', description: '', status: 'installed'};
    const operation = deferred<{message: string; packages: string[]}>();
    const list = vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [pkg, otherPkg],
      metadataUpdatedAt: null,
    });
    const install = vi.spyOn(opkgClient, 'install').mockReturnValue(operation.promise);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    showAllPackagesTab(host);

    const table = host.querySelector('mndw-table') as
      | (HTMLElement & {
        rows: Array<PackageEntry & {busyAction?: string; actionsDisabled: boolean}>;
      })
      | null;

    table?.dispatchEvent(
      new CustomEvent(
        'mndwselectionchange',
        {
          bubbles: true,
          detail: {selected: ['curl']},
        },
      ),
    );
    flushSync();

    findButton('Install (1)')?.click();

    await vi.waitFor(() => expect(install).toHaveBeenCalledWith(['curl']));
    flushSync();

    expect(host.querySelector('mndw-table')).toBe(table);
    expect(table?.rows[0]?.busyAction).toBe('install');
    expect(table?.rows[1]?.actionsDisabled).toBe(true);
    expect(findButton('Install (1)')?.disabled).toBe(true);
    await vi.waitFor(() => {
      expect(
        host.querySelector<HTMLElement & {disabled: boolean}>('mndw-button[data-package="vim"]')?.disabled,
      ).toBe(true);
    });

    operation.resolve({message: 'Installed', packages: ['curl']});
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      expect(host.querySelector('.selection-row .selection-hint')).not.toBeNull();
    });
  });

  it('disables expanded-row remove actions while another package action runs', async () => {
    const installable: PackageEntry = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'available',
    };
    const updatable: PackageEntry = {
      name: 'vim',
      version: '1',
      description: '',
      status: 'update_available',
    };
    const operation = deferred<{message: string; packages: string[]}>();

    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [installable, updatable],
      metadataUpdatedAt: null,
    });

    vi.spyOn(opkgClient, 'info').mockResolvedValue({...updatable, dependencies: []});

    const install = vi.spyOn(opkgClient, 'install').mockReturnValue(operation.promise);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    showAllPackagesTab(host);
    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwrowexpand',
        {
          bubbles: true,
          detail: {expanded: ['vim']},
        },
      ),
    );
    await vi.waitFor(() => expect(host.querySelector('mndw-button[data-package-action="detail"]')).not.toBeNull());
    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwselectionchange',
        {
          bubbles: true,
          detail: {selected: ['curl']},
        },
      ),
    );
    flushSync();

    findButton('Install (1)')?.click();

    await vi.waitFor(() => expect(install).toHaveBeenCalledWith(['curl']));
    await vi.waitFor(() => {
      expect(
        host.querySelector<HTMLElement & {disabled: boolean}>(
          'mndw-button[data-package-action="detail"]',
        )?.disabled,
      ).toBe(true);
    });

    operation.resolve({message: 'Installed', packages: ['curl']});
    await vi.waitFor(() =>
      expect(
        host.querySelector<HTMLElement & {disabled: boolean}>(
          'mndw-button[data-package-action="detail"]',
        )?.disabled,
      ).toBe(false)
    );
  });

  it('keeps the table mounted while checking for updates', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'installed'};
    const operation = deferred<{message: string}>();
    const list = vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [pkg],
      metadataUpdatedAt: null,
    });
    const update = vi.spyOn(opkgClient, 'update').mockReturnValue(operation.promise);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const table = host.querySelector('mndw-table');

    findButton('Check for updates')?.click();

    await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
    flushSync();

    expect(host.querySelector('mndw-table')).toBe(table);
    expect(findButton('Check for updates')?.disabled).toBe(true);
    expect(host.querySelector('.status-row')?.getAttribute('data-state')).toBe('checking');
    expect(statusText(host)).toBe('Checking…');

    operation.resolve({message: 'Metadata refreshed'});
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(host.querySelector('mndw-table')).toBe(table);
  });

  it('says in the row that a check failed until the next check starts, and leaves the button usable', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'installed'};
    const retry = deferred<{message: string}>();

    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [pkg],
      metadataUpdatedAt: new Date(referenceTime.getTime() - 2 * 60 * 60_000).toISOString(),
    });
    vi.spyOn(opkgClient, 'update')
      .mockRejectedValueOnce(new OpkgError('opkg update: no route to host', 'OPKG_FAILED'))
      .mockReturnValueOnce(retry.promise);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    expect(statusText(host)).toBe('Package list updated 2 hours ago');

    findButton('Check for updates')?.click();

    await vi.waitFor(() => expect(host.querySelector('.status-row')?.getAttribute('data-state')).toBe('failed'));
    expect(statusText(host)).toBe('Could not check for updates.');
    expect(host.querySelector('.status-row mndw-icon')?.getAttribute('name')).toBe('circle-x');
    expect(findButton('Check for updates')?.disabled).toBe(false);
    expect(toast.toasts.map(({message}) => message)).toContain('opkg update: no route to host');

    findButton('Check for updates')?.click();
    flushSync();

    expect(statusText(host)).toBe('Checking…');
    retry.resolve({message: 'Metadata refreshed'});
    await vi.waitFor(() => expect(findButton('Check for updates')?.disabled).toBe(false));
    expect(host.querySelector('.status-row')?.getAttribute('data-state')).not.toBe('failed');
  });

  it('matches package descriptions in the search field', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [
        {name: 'curl', version: '1', description: 'Command line transfer tool', status: 'installed'},
        {name: 'git', version: '2', description: 'Version control system', status: 'installed'},
      ],
      metadataUpdatedAt: null,
    });

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const search = host.querySelector<HTMLElement & {value: string}>('mndw-input[type="search"]');

    if (search === null) {
      throw new Error('search input not rendered');
    }

    search.value = 'TRANSFER TOOL';

    search.dispatchEvent(new Event('input', {bubbles: true}));
    flushSync();

    const table = host.querySelector('mndw-table') as (HTMLElement & {rows: PackageEntry[]}) | null;

    expect(table).not.toBeNull();
    expect(table?.rows.map((pkg) => pkg.name)).toEqual(['curl']);
  });

  it('excludes mndw from bulk Update but includes lighttpd', async () => {
    const list = vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [
        {name: 'updatable', version: '1', description: '', status: 'update_available'},
        {name: 'mndw', version: '1', description: '', status: 'update_available'},
        {name: 'lighttpd', version: '1', description: '', status: 'update_available'},
      ],
      metadataUpdatedAt: null,
    });
    const upgrade = vi.spyOn(opkgClient, 'upgrade').mockResolvedValue({
      message: 'Updated',
      packages: ['updatable', 'lighttpd'],
    });

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    showAllPackagesTab(host);
    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwselectionchange',
        {
          bubbles: true,
          detail: {selected: ['updatable', 'mndw', 'lighttpd']},
        },
      ),
    );
    flushSync();

    expect(findButton('Update (2)')).toBeDefined();
    findButton('Update (2)')?.click();

    await vi.waitFor(() => expect(upgrade).toHaveBeenCalledWith(['updatable', 'lighttpd']));
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('reconciles a partially completed bulk action after rejection and clears selection', async () => {
    const initialPackages: PackageEntry[] = [
      {name: 'curl', version: '1', description: '', status: 'update_available'},
      {name: 'vim', version: '1', description: '', status: 'update_available'},
    ];
    const partialPackages: PackageEntry[] = [
      {name: 'curl', version: '1', description: '', status: 'installed'},
      {name: 'vim', version: '1', description: '', status: 'update_available'},
    ];
    const list = vi.spyOn(opkgClient, 'list')
      .mockResolvedValueOnce({packages: initialPackages, metadataUpdatedAt: null})
      .mockResolvedValueOnce({packages: partialPackages, metadataUpdatedAt: null});
    const upgrade = vi.spyOn(opkgClient, 'upgrade').mockRejectedValue(
      new OpkgError('Update stopped after partial completion', 'OPKG_FAILED'),
    );

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    showAllPackagesTab(host);
    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwselectionchange',
        {
          bubbles: true,
          detail: {selected: ['curl', 'vim']},
        },
      ),
    );
    flushSync();

    findButton('Update (2)')?.click();

    await vi.waitFor(() => expect(upgrade).toHaveBeenCalledWith(['curl', 'vim']));
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));

    const table = host.querySelector('mndw-table') as
      | (HTMLElement & {
        rows: Array<PackageEntry & {actionsDisabled: boolean}>;
      })
      | null;

    await vi.waitFor(() => {
      expect(table?.rows.map(({name, status}) => [name, status])).toEqual([
        ['curl', 'installed'],
        ['vim', 'update_available'],
      ]);
    });
    expect(toast.toasts.map(({message}) => message)).toContain('Update stopped after partial completion');
    expect(host.querySelector('.selection-row .selection-hint')).not.toBeNull();
    expect(table?.rows.every((row) => !row.actionsDisabled)).toBe(true);
    expect(findButton('Check for updates')?.disabled).toBe(false);
    expect(host.querySelector<HTMLElement & {disabled: boolean}>('mndw-button[data-package="vim"]')?.disabled)
      .toBe(false);
  });

  it('keeps rows and shows a retry alert when a successful mutation reload fails', async () => {
    const update: PackageEntry = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'update_available',
    };
    const installed = {...update, version: '2', status: 'installed' as const};
    const list = vi.spyOn(opkgClient, 'list')
      .mockResolvedValueOnce({packages: [update], metadataUpdatedAt: null})
      .mockRejectedValueOnce(new OpkgError('Package list is temporarily unavailable', 'OPKG_FAILED'))
      .mockResolvedValueOnce({packages: [installed], metadataUpdatedAt: null});

    vi.spyOn(opkgClient, 'upgrade').mockResolvedValue({message: 'Updated curl', packages: ['curl']});

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const table = host.querySelector('mndw-table') as (HTMLElement & {rows: PackageEntry[]}) | null;

    findButton('Update')?.click();

    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(host.querySelector('.package-load-error')?.textContent)
        .toContain('Package list is temporarily unavailable')
    );
    expect(host.querySelector('mndw-table')).toBe(table);
    expect(table?.rows[0]?.version).toBe('1');
    expect(toast.toasts.map(({message}) => message)).toContain('Updated curl');

    host.querySelector<HTMLElement>('.package-load-error mndw-button')?.click();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(host.querySelector('.package-load-error')).toBeNull());
    expect(table?.rows[0]?.version).toBe('2');
  });

  it('shows metadata success and stale-list alert when its follow-up reload fails', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'installed'};
    const list = vi.spyOn(opkgClient, 'list')
      .mockResolvedValueOnce({packages: [pkg], metadataUpdatedAt: null})
      .mockRejectedValueOnce(new OpkgError('Package list is stale', 'OPKG_FAILED'));

    vi.spyOn(opkgClient, 'update').mockResolvedValue({message: 'Metadata refreshed'});

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const table = host.querySelector('mndw-table');

    findButton('Check for updates')?.click();

    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(host.querySelector('.package-load-error')?.textContent)
        .toContain('Package list is stale')
    );
    expect(host.querySelector('mndw-table')).toBe(table);
    expect(toast.toasts.map(({message}) => message)).toContain('Metadata refreshed');
  });

  it('shows only applicable bulk actions with counts and clears selection', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [
        {name: 'installable', version: '1', description: '', status: 'available'},
        {name: 'updatable', version: '1', description: '', status: 'update_available'},
        {name: 'removable', version: '1', description: '', status: 'installed'},
        {name: 'mndw', version: '1', description: '', status: 'installed'},
      ],
      metadataUpdatedAt: null,
    });

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    showAllPackagesTab(host);
    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwselectionchange',
        {
          bubbles: true,
          detail: {selected: ['installable', 'updatable', 'removable', 'mndw']},
        },
      ),
    );
    flushSync();

    expect(findButton('Install (1)')).toBeDefined();
    expect(findButton('Update (1)')).toBeDefined();
    expect(findButton('Remove (2)')).toBeDefined();
    expect(findButton('Clear selection')).toBeDefined();
    expect(host.querySelector('.selection-row .selected-count')?.textContent).toContain('Selected: 4');
    expect([...host.querySelectorAll('.selection-row mndw-button')]).toHaveLength(4);
    // Removing is the one action that cannot be undone, in the worded row as in the icon row.
    expect(variantOf(findButton('Remove (2)'))).toBe('danger');
    expect(variantOf(findButton('Install (1)'))).toBe('primary');
    expect(selectionStatus(host)).toBe('Selected: 4');

    findButton('Clear selection')?.click();
    flushSync();

    expect(host.querySelector('.selection-row .selection-hint')).not.toBeNull();
    expect(selectionStatus(host)).toBe('');
  });

  it.each([
    {error: new OpkgError('Package index is unavailable', 'OPKG_FAILED'), expected: 'Package index is unavailable'},
    {error: new Error('private failure detail'), expected: 'Failed to load packages'},
  ])('offers Retry and shows the selected load error', async ({error, expected}) => {
    const list = vi.spyOn(opkgClient, 'list')
      .mockRejectedValueOnce(error)
      .mockResolvedValue({packages: [], metadataUpdatedAt: null});

    renderPanel();

    await vi.waitFor(() => expect(host.textContent).toContain(expected));
    expect(host.textContent).not.toContain('private failure detail');
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(toast.toasts).toHaveLength(0);

    const retry = [...host.querySelectorAll('mndw-button')].find((button) => {
      return button.textContent?.trim() === 'Retry';
    });

    expect(retry).toBeDefined();
    retry?.click();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(host.querySelector('mndw-empty-state')).not.toBeNull());
  });

  it('shows an actionable empty state when no packages are installed', async () => {
    const list = vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [], metadataUpdatedAt: null});

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-empty-state')).not.toBeNull());

    const emptyState = host.querySelector('mndw-empty-state');

    expect(emptyState).not.toBeNull();
    expect(emptyState?.shadowRoot?.querySelector('[part="title"]')?.textContent).toContain('No packages found');

    const refresh = host.querySelector<HTMLElement>('mndw-empty-state mndw-button');

    expect(refresh?.textContent?.trim()).toBe('Check for updates');
    refresh?.click();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('clears search and shows all packages from the no-match empty state', async () => {
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{name: 'curl', version: '1', description: '', status: 'installed'}],
      metadataUpdatedAt: null,
    });

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const search = host.querySelector<HTMLElement & {value: string}>('mndw-input[type="search"]');

    if (search === null) {
      throw new Error('search input not rendered');
    }

    search.value = 'missing';

    search.dispatchEvent(new Event('input', {bubbles: true}));
    flushSync();

    const emptyState = host.querySelector('mndw-empty-state');

    expect(emptyState).not.toBeNull();
    await emptyState?.updateComplete;
    expect(emptyState?.shadowRoot?.querySelector('[part="title"]')?.textContent)
      .toContain('No packages match your filter');

    const showAll = emptyState?.querySelector<HTMLElement>('mndw-button');

    showAll?.focus();
    showAll?.click();
    flushSync();

    const table = host.querySelector('mndw-table') as (HTMLElement & {rows: PackageEntry[]}) | null;

    expect(table?.rows.map((pkg) => pkg.name)).toEqual(['curl']);
    await vi.waitFor(() => expect(document.activeElement).toBe(search));
  });

  it('returns focus to the package action after its row reloads', async () => {
    const update: PackageEntry = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'update_available',
    };
    const installed = {...update, version: '2', status: 'installed' as const};
    const list = vi.spyOn(opkgClient, 'list')
      .mockResolvedValueOnce({packages: [update], metadataUpdatedAt: null})
      .mockResolvedValueOnce({packages: [installed], metadataUpdatedAt: null});
    const upgrade = vi.spyOn(opkgClient, 'upgrade').mockResolvedValue({message: 'Updated', packages: ['curl']});

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const updateButton = [...host.querySelectorAll('mndw-button')].find((button) => {
      return button.textContent?.trim() === 'Update';
    });

    expect(updateButton).toBeDefined();
    updateButton?.focus();
    expect(document.activeElement).toBe(updateButton);
    updateButton?.click();

    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(upgrade).toHaveBeenCalledWith(['curl']));
    await vi.waitFor(() => {
      const removeButton = [...host.querySelectorAll('mndw-button')].find((button) => {
        return button.textContent?.trim() === 'Remove';
      });

      expect(document.activeElement).toBe(removeButton);
    });
  });

  it('shows the Settings link instead of Update for mndw', async () => {
    const update: PackageEntry = {
      name: 'mndw',
      version: '1',
      description: '',
      status: 'update_available',
    };

    vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [update], metadataUpdatedAt: null});

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const settingsLink = host.querySelector<HTMLAnchorElement>('.settings-update-link');

    expect(settingsLink?.textContent?.trim()).toBe('Update in Settings');
    expect(settingsLink?.getAttribute('href')).toBe('/settings/self-update');
    expect(host.querySelector('mndw-button[data-package="mndw"]')).toBeNull();
  });

  it('focuses Check for updates when an action removes its package row', async () => {
    const update: PackageEntry = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'update_available',
    };
    const list = vi.spyOn(opkgClient, 'list')
      .mockResolvedValueOnce({packages: [update], metadataUpdatedAt: null})
      .mockResolvedValueOnce({packages: [], metadataUpdatedAt: null});

    vi.spyOn(opkgClient, 'upgrade').mockResolvedValue({message: 'Updated', packages: ['curl']});

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const updateButton = [...host.querySelectorAll('mndw-button')].find((button) => {
      return button.textContent?.trim() === 'Update';
    });

    updateButton?.focus();
    updateButton?.click();

    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      const refreshButton = [...host.querySelectorAll('mndw-button')].find((button) => {
        return button.textContent?.trim() === 'Check for updates';
      });

      expect(document.activeElement).toBe(refreshButton);
    });
  });

  it('returns focus to expanded Remove after confirming and reloading its row', async () => {
    const update: PackageEntry = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'update_available',
    };
    const info: PackageInfo = {...update, dependencies: []};
    const list = vi.spyOn(opkgClient, 'list')
      .mockResolvedValueOnce({packages: [update], metadataUpdatedAt: null})
      .mockResolvedValueOnce({packages: [update], metadataUpdatedAt: null});

    vi.spyOn(opkgClient, 'info').mockResolvedValue(info);
    vi.spyOn(opkgClient, 'remove').mockResolvedValue({message: 'Removed', packages: ['curl']});

    let resolveConfirmation: ((confirmed: boolean) => void) | undefined;

    confirmHost.mockReturnValue(
      new Promise((resolve) => {
        resolveConfirmation = resolve;
      }),
    );

    renderPanel();

    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());
    host.querySelector('mndw-table')?.dispatchEvent(
      new CustomEvent(
        'mndwrowexpand',
        {
          bubbles: true,
          detail: {expanded: ['curl']},
        },
      ),
    );

    await vi.waitFor(() => expect(host.querySelector('.detail mndw-button')).not.toBeNull());

    const detailRemove = host.querySelector<HTMLElement>('.detail mndw-button');

    detailRemove?.focus();
    detailRemove?.click();

    await vi.waitFor(() => expect(confirmHost).toHaveBeenCalledOnce());
    resolveConfirmation?.(true);

    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => {
      const refreshedRemove = host.querySelector<HTMLElement>('.detail mndw-button');

      expect(refreshedRemove).not.toBeNull();
      expect(document.activeElement).toBe(refreshedRemove);
    });
  });
});

const expectCompactMeta = async (host: HTMLElement): Promise<void> => {
  await vi.waitFor(() =>
    expect(host.querySelector('.package-compact-meta')?.textContent?.replaceAll('\u00a0', ' ')).toContain(
      '8.1 → 8.2 · Update available',
    )
  );
};

describe('PackagesPanel compact layout', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  it('keeps the same three icon buttons in the selection row, so the list does not move', async () => {
    await setLocale('en');

    const install = deferred<{message: string; packages: string[]}>();

    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [
        {name: 'installable', version: '1', description: '', status: 'available'},
        {name: 'removable', version: '1', description: '', status: 'installed'},
      ],
      metadataUpdatedAt: null,
    });
    vi.spyOn(opkgClient, 'install').mockReturnValue(install.promise);

    const host = document.createElement('div');

    document.body.appendChild(host);

    const component = mount(PackagesPanel, {target: host, context, props: {now: () => new Date(referenceTime)}});

    try {
      flushSync();
      await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

      const panel = host.querySelector('.packages-panel');

      if (panel === null) {
        throw new Error('Expected package panel');
      }

      TestResizeObserver.observing(panel).resize(360);
      flushSync();
      showAllPackagesTab(host);

      const buttons = (): Array<HTMLElement & {disabled: boolean}> => [
        ...host.querySelectorAll<HTMLElement & {disabled: boolean}>('.selection-row mndw-button'),
      ];
      const cells = host.querySelectorAll('.selection-cell');
      const label = (button: HTMLElement): string | null => button.getAttribute('aria-label');

      // At rest the buttons are there too, in a cell that is hidden and takes no focus and no reading.
      expect(buttons().map(label)).toEqual(['Install (0)', 'Update (0)', 'Remove (0)']);
      expect(buttons().every((button) => button.disabled)).toBe(true);
      expect(cells[0]?.hasAttribute('inert')).toBe(false);
      expect(cells[1]?.hasAttribute('inert')).toBe(true);
      expect(selectionStatus(host)).toBe('');

      selectPackages(host, ['installable']);

      expect(buttons().map(label)).toEqual(['Install (1)', 'Update (0)', 'Remove (0)']);
      expect(buttons().map((button) => button.disabled)).toEqual([false, true, true]);
      expect(buttons().map(variantOf)).toEqual(['secondary', 'secondary', 'danger']);
      expect(cells[0]?.hasAttribute('inert')).toBe(true);
      expect(cells[1]?.hasAttribute('inert')).toBe(false);
      expect(selectionStatus(host)).toBe('Selected: 1');
      expect(host.querySelector('.selection-row .selected-count')?.getAttribute('aria-hidden')).toBe('true');

      selectPackages(host, ['installable', 'removable']);
      expect(buttons().map(label)).toEqual(['Install (1)', 'Update (0)', 'Remove (1)']);
      expect(selectionStatus(host)).toBe('Selected: 2');

      buttons()[0]?.click();
      await vi.waitFor(() => expect(buttons().every((button) => button.disabled)).toBe(true));
      install.resolve({message: 'Installed', packages: ['installable']});
      await vi.waitFor(() => expect(buttons().map(label)).toEqual(['Install (0)', 'Update (0)', 'Remove (0)']));
      expect(selectionStatus(host)).toBe('');
    } finally {
      await unmount(component);
      host.remove();
      vi.restoreAllMocks();
    }
  });

  it('switches package rows and auto-sizes the name column at the panel-width breakpoint', async () => {
    await setLocale('en');
    vi.spyOn(opkgClient, 'list').mockResolvedValue({
      packages: [{
        name: 'curl',
        version: '8.1',
        newVersion: '8.2',
        description: 'Command line transfer tool',
        status: 'update_available',
      }],
      metadataUpdatedAt: null,
    });

    const host = document.createElement('div');

    document.body.appendChild(host);

    const component = mount(
      PackagesPanel,
      {
        target: host,
        context,
        props: {now: () => new Date(referenceTime)},
      },
    );

    try {
      flushSync();
      await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

      const table = host.querySelector('mndw-table') as
        | (HTMLElement & {
          columns: Array<{id: string; width?: string}>;
          hiddenColumns?: string[];
          rows: Array<PackageEntry & {compact: boolean}>;
        })
        | null;

      if (table === null) {
        throw new Error('Expected package table');
      }

      const panel = host.querySelector('.packages-panel');

      if (panel === null) {
        throw new Error('Expected package panel');
      }

      const observer = TestResizeObserver.observing(panel);

      observer.resize(360);
      flushSync();

      await vi.waitFor(() => expect(table.hiddenColumns).toEqual(['version', 'status']));
      expect(panel.classList.contains('compact')).toBe(true);
      expect(table.rows[0]?.compact).toBe(true);
      expect(table.columns.find((column) => column.id === 'name')?.width).toBeUndefined();
      await expectCompactMeta(host);

      expectRefreshButton(host, true);

      observer.resize(640);
      flushSync();
      await vi.waitFor(() => expect(table.hiddenColumns).toEqual([]));
      expect(table.rows[0]?.compact).toBe(false);
      expectRefreshButton(host, false);
      expect(table.columns.find((column) => column.id === 'name')?.width).toBe('11.25rem');
      await vi.waitFor(() => expect(host.querySelector('.package-compact-meta')).toBeNull());
    } finally {
      await unmount(component);
      host.remove();
      vi.restoreAllMocks();
    }
  });
});
