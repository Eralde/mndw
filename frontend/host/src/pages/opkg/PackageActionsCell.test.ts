// @vitest-environment happy-dom
import {MNDW_TAB_CHANGE_EVENT, defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import type {PackageEntry} from '../../services/opkg-client.js';
import {createHostServices} from '../../host-services.js';
import {createTestLocaleController} from '../../testing/test-locale.js';
import {appState} from '../../state/app.svelte.js';
import PackageActionsCell from './PackageActionsCell.svelte';
import type {PackageCellRow, PackageRowAction} from './package-actions-renderer.svelte.js';
import {TestResizeObserver} from './test-resize-observer.js';

const {confirmHost} = vi.hoisted(() => ({confirmHost: vi.fn()}));

vi.mock('../../services/overlay/host-overlay.js', () => ({confirmHost}));

import PackagesPanel from './PackagesPanel.svelte';

const services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});
const toast = services.toast;
const opkgClient = services.opkgClient;
const {context} = createTestLocaleController(services);

let host: HTMLElement;
let component: ReturnType<typeof mount> | undefined;

function mountCell(row: PackageCellRow, onAction: (action: PackageRowAction) => void = vi.fn()): HTMLElement {
  const target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(
    PackageActionsCell,
    {
      target,
      props: {row, onAction, onUpdateInSettings: vi.fn()},
    },
  );

  flushSync();

  return target;
}

function renderPanel(): void {
  host = document.createElement('div');

  document.body.appendChild(host);

  component = mount(
    PackagesPanel,
    {
      target: host,
      context,
      props: {now: () => new Date('2026-12-04T12:00:00.000Z')},
    },
  );

  flushSync();
}

function showAllPackagesTab(): void {
  host.querySelector('mndw-tabs')?.dispatchEvent(
    new CustomEvent(MNDW_TAB_CHANGE_EVENT, {detail: {value: 'all'}}),
  );
  flushSync();
}

function actionButton(name: string): (HTMLElement & {disabled: boolean}) | null {
  return host.querySelector<HTMLElement & {disabled: boolean}>(
    `mndw-button[data-package="${name}"][data-package-action="primary"]`,
  );
}

beforeAll(() => {
  defineMndwUi();
});

beforeEach(() => {
  TestResizeObserver.reset();
  vi.stubGlobal('ResizeObserver', TestResizeObserver);

  appState.locale = 'en';

  toast.clear();
  confirmHost.mockReset();
  confirmHost.mockResolvedValue(true);
});

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);

    component = undefined;
  }

  toast.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  host?.remove();

  document.body.innerHTML = '';
});

describe('PackageActionsCell', () => {
  it.each(
    [
      {status: 'available', label: 'Install', action: 'install'},
      {status: 'update_available', label: 'Update', action: 'upgrade'},
      {status: 'installed', label: 'Remove', action: 'remove'},
    ] as const,
  )('sends the $action action when $label is clicked', ({status, label, action}) => {
    const onAction = vi.fn();
    const row = {name: 'curl', version: '1', description: '', status} satisfies PackageCellRow;
    const target = mountCell(row, onAction);
    const button = target.querySelector<HTMLElement & {disabled: boolean}>('mndw-button');

    expect(button?.textContent?.trim()).toBe(label);
    button?.click();

    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith(action);
  });

  it('does not run a disabled action', async () => {
    const onAction = vi.fn();
    const row = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'installed',
      actionsDisabled: true,
    } satisfies PackageCellRow;
    const target = mountCell(row, onAction);
    const button = target.querySelector<HTMLElement & {disabled: boolean; updateComplete: Promise<unknown>}>(
      'mndw-button',
    );

    expect(button?.disabled).toBe(true);
    await button?.updateComplete;

    const inner = button?.shadowRoot?.querySelector<HTMLButtonElement>('button');

    expect(inner?.disabled).toBe(true);
    inner?.click();

    expect(onAction).not.toHaveBeenCalled();
  });

  it('replaces the action with progress text while the package is busy', () => {
    const row = {
      name: 'curl',
      version: '1',
      description: '',
      status: 'installed',
      busyAction: 'remove',
    } satisfies PackageCellRow;
    const target = mountCell(row);

    expect(target.querySelector('mndw-button')).toBeNull();
    expect(target.querySelector('[role="status"]')?.textContent?.trim()).toBe('Removing…');
  });
});

describe('PackageActionsCell inside PackagesPanel', () => {
  it('asks for confirmation before removing and runs only after approval', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'installed'};
    const list = vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [pkg], metadataUpdatedAt: null});
    const remove = vi.spyOn(opkgClient, 'remove').mockResolvedValue({message: 'Removed', packages: ['curl']});
    let resolveConfirmation: ((confirmed: boolean) => void) | undefined;

    confirmHost.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveConfirmation = resolve;
      }),
    );

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    actionButton('curl')?.click();

    await vi.waitFor(() => expect(confirmHost).toHaveBeenCalledOnce());
    expect(remove).not.toHaveBeenCalled();

    resolveConfirmation?.(true);

    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    expect(remove).toHaveBeenCalledWith(['curl']);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('does not remove when confirmation is denied', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'installed'};
    const remove = vi.spyOn(opkgClient, 'remove').mockResolvedValue({message: 'Removed', packages: ['curl']});

    vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [pkg], metadataUpdatedAt: null});
    confirmHost.mockResolvedValue(false);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    actionButton('curl')?.click();

    await vi.waitFor(() => expect(confirmHost).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(remove).not.toHaveBeenCalled();
  });
});

describe('PackageActionsCell action execution', () => {
  it.each(
    [
      {status: 'available', action: 'install'},
      {status: 'update_available', action: 'upgrade'},
    ] as const,
  )('runs $action without confirmation', async ({status, action}) => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status};
    const operation = action === 'install'
      ? vi.spyOn(opkgClient, 'install')
      : vi.spyOn(opkgClient, 'upgrade');

    vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [pkg], metadataUpdatedAt: null});
    operation.mockResolvedValue({message: 'Done', packages: ['curl']});

    renderPanel();
    showAllPackagesTab();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    actionButton('curl')?.click();

    await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
    expect(confirmHost).not.toHaveBeenCalled();
  });
});

describe('PackageActionsCell repeat clicks', () => {
  it('runs a remove once when the action is double clicked', async () => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status: 'installed'};
    const remove = vi.spyOn(opkgClient, 'remove').mockResolvedValue({message: 'Removed', packages: ['curl']});

    vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [pkg], metadataUpdatedAt: null});
    confirmHost.mockResolvedValue(true);

    renderPanel();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const button = actionButton('curl');

    button?.click();
    button?.click();

    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    await Promise.resolve();
    await Promise.resolve();

    expect(remove).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith(['curl']);
  });

  it.each(
    [
      {status: 'available', action: 'install'},
      {status: 'update_available', action: 'upgrade'},
    ] as const,
  )('runs $action once when the action is double clicked', async ({status, action}) => {
    const pkg: PackageEntry = {name: 'curl', version: '1', description: '', status};
    const operation = action === 'install'
      ? vi.spyOn(opkgClient, 'install')
      : vi.spyOn(opkgClient, 'upgrade');

    vi.spyOn(opkgClient, 'list').mockResolvedValue({packages: [pkg], metadataUpdatedAt: null});
    operation.mockResolvedValue({message: 'Done', packages: ['curl']});

    renderPanel();
    showAllPackagesTab();
    await vi.waitFor(() => expect(host.querySelector('mndw-table')).not.toBeNull());

    const button = actionButton('curl');

    button?.click();
    button?.click();

    await vi.waitFor(() => expect(operation).toHaveBeenCalledOnce());
    await Promise.resolve();
    await Promise.resolve();

    expect(operation).toHaveBeenCalledOnce();
    expect(operation).toHaveBeenCalledWith(['curl']);
  });
});
