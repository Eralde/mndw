// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {UPDATE_DIGEST, withPendingUpdate} from '../../../testing/plugin-update.js';
import PendingApprovals from './PendingApprovals.svelte';
import type {PluginRowState} from './reconcile.js';

const {setLocale} = createTestLocaleController();

const item: PluginListEntry = {
  type: 'page',
  name: 'network-tools',
  version: '1.0.0',
  label: 'Network Tools',
  entry: 'index.js',
  source: 'upload',
  approval: 'pending',
  enabled: false,
  route: '/network-tools',
  backend: {
    routes: {status: {transport: 'http', method: 'GET', path: 'status'}},
  },
};

function mountPendingApprovals(props: Partial<{
  items: PluginListEntry[];
  confirmingName: string | null;
  rowStateFor: (name: string) => PluginRowState | undefined;
  onApprove: (name: string) => void;
  onDeny: (name: string) => void;
  onRequestConfirm: (name: string) => void;
  onCancelConfirm: () => void;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
}> = {}): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(
    PendingApprovals,
    {
      target,
      props: {
        items: [item],
        confirmingName: null,
        rowStateFor: () => undefined,
        onApprove: vi.fn(),
        onDeny: vi.fn(),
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

describe('PendingApprovals', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('approves a pending plugin', () => {
    const onApprove = vi.fn();
    const {component, target} = mountPendingApprovals({onApprove});

    expect(target.textContent).toContain('Pending approvals');
    expect(target.textContent).toContain('Network Tools');
    expect(target.textContent).toContain('network-tools');
    expect(target.textContent).toContain('status: GET status');

    target.querySelector<HTMLButtonElement>('.mndw-pending__approve')?.click();

    expect(onApprove).toHaveBeenCalledWith('network-tools');

    void unmount(component);
  });

  it('keeps approval enabled when it displays an SDK version warning', () => {
    const {component, target} = mountPendingApprovals({
      items: [{...item, lock: {sdkVersion: '2.0.0', sharedDependencies: {}}}],
    });
    const approveButton = target.querySelector<HTMLButtonElement>('.mndw-pending__approve');

    expect(target.textContent).toContain('Version compatibility');
    expect(approveButton?.disabled).toBe(false);

    void unmount(component);
  });

  it('updates pending-approval labels after a locale commit', async () => {
    const {component, target} = mountPendingApprovals();

    try {
      expect(target.textContent).toContain('Pending approvals');
      expect(target.textContent).toContain('Deny');
      expect(target.textContent).toContain('Approve');

      await setLocale('ru');
      flushSync();

      expect(target.textContent).toContain('Ожидающие подтверждения');
      expect(target.textContent).toContain('Отклонить');
      expect(target.textContent).toContain('Подтвердить');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('shows a pending plugin by its list name across a locale switch', async () => {
    const localized: PluginListEntry = {
      ...item,
      label: 'Manifest label',
      i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      names: {en: {label: 'Network Tools'}, ru: {label: 'Сетевые инструменты'}},
    };
    const {component, target} = mountPendingApprovals({
      items: [localized],
      confirmingName: 'network-tools',
    });

    try {
      expect(target.textContent).toContain('Network Tools');
      expect(target.textContent).not.toContain('Manifest label');
      expect(target.querySelector('.mndw-pending__confirmation')?.textContent).toContain('Deny Network Tools?');

      await setLocale('ru');
      flushSync();

      expect(target.textContent).toContain('Сетевые инструменты');
      expect(target.textContent).not.toContain('Manifest label');
      expect(target.querySelector('.mndw-pending__confirmation')?.textContent).toContain(
        'Отклонить Сетевые инструменты?',
      );
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('requests denial confirmation without local confirmation state', () => {
    const onRequestConfirm = vi.fn();
    const {component, target} = mountPendingApprovals({onRequestConfirm});

    target.querySelector<HTMLButtonElement>('.mndw-pending__deny')?.click();

    expect(onRequestConfirm).toHaveBeenCalledWith('network-tools');
    expect(target.querySelector('.mndw-pending__confirm')).toBeNull();

    void unmount(component);
  });

  it('denies after parent supplies matching confirmation state', () => {
    const onDeny = vi.fn();
    const onCancelConfirm = vi.fn();
    const {component, target} = mountPendingApprovals({
      confirmingName: 'network-tools',
      onDeny,
      onCancelConfirm,
    });

    expect(target.querySelector('.mndw-pending__confirmation')?.textContent).toContain('Deny Network Tools?');

    const cancel = target.querySelector<HTMLElement & {variant: string}>('.mndw-pending__cancel');

    // One row, Cancel first and secondary, as in the overlay's own confirmation.
    expect(cancel?.parentElement?.classList.contains('mndw-pending__actions')).toBe(true);
    expect([...(cancel?.parentElement?.children ?? [])].map((button) => button.classList[0])).toEqual([
      'mndw-pending__cancel',
      'mndw-pending__confirm',
    ]);
    expect(cancel?.variant).toBe('secondary');

    target.querySelector<HTMLButtonElement>('.mndw-pending__confirm')?.click();
    expect(onDeny).toHaveBeenCalledWith('network-tools');

    target.querySelector<HTMLButtonElement>('.mndw-pending__cancel')?.click();
    expect(onCancelConfirm).toHaveBeenCalledOnce();

    void unmount(component);
  });

  it('renders an error for matching pending plugin', () => {
    const {component, target} = mountPendingApprovals({
      rowStateFor: (name) =>
        name === 'network-tools'
          ? {state: 'error', message: 'Approval failed'}
          : undefined,
    });

    const error = target.querySelector('.mndw-alert--danger');

    expect(error?.getAttribute('role')).toBe('alert');
    expect(error?.textContent).toContain('Approval failed');

    void unmount(component);
  });
});

describe('PendingApprovals for an update', () => {
  const installed: PluginListEntry = {...item, approval: 'approved', enabled: true};

  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows the versions, the size and what changed, and decides by digest', () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const update = withPendingUpdate(
      installed,
      {
        size: 1843200,
        changes: {needsApproval: true, backendFiles: true, otherFiles: true},
        entry: {backend: {routes: {export: {transport: 'http', method: 'POST', path: 'export'}}}},
      },
    );
    const {component, target} = mountPendingApprovals({items: [update], onApprove, onDeny});

    expect(target.querySelector('.mndw-pending__update')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      '1.0.0 → 1.1.0 · 1.8 MB',
    );
    expect(target.textContent).toContain('Backend program changed');
    expect(target.textContent).toContain('Other plugin files changed; this backend can read them');
    // The staged version is what the operator is asked to approve, not the installed one.
    expect(target.textContent).toContain('export: POST export');
    expect(target.textContent).not.toContain('status: GET status');

    target.querySelector<HTMLButtonElement>('.mndw-pending__approve')?.click();
    expect(onApprove).toHaveBeenCalledWith('network-tools', UPDATE_DIGEST);

    void unmount(component);
  });

  it('declines through the confirmation with the digest', () => {
    const onDeny = vi.fn();
    const {component, target} = mountPendingApprovals({
      items: [withPendingUpdate(installed)],
      confirmingName: 'network-tools',
      onDeny,
    });

    target.querySelector<HTMLButtonElement>('.mndw-pending__confirm')?.click();
    expect(onDeny).toHaveBeenCalledWith('network-tools', UPDATE_DIGEST);

    void unmount(component);
  });

  it('asks only for a confirmation when the backend is unchanged', () => {
    const {component, target} = mountPendingApprovals({
      items: [withPendingUpdate(
        installed,
        {
          needsApproval: false,
          changes: {needsApproval: false, backendFiles: false, otherFiles: false},
        },
      )],
    });

    expect(target.textContent).toContain('Nothing that needs approval changed.');
    expect(target.textContent).not.toContain('status: GET status');
    expect(target.querySelector('.mndw-pending__approve')?.textContent?.trim()).toBe('Update');
    // Declining deletes the staged update, so it never reads "Cancel".
    expect(target.querySelector('.mndw-pending__deny')?.textContent?.trim()).toBe('Decline');

    void unmount(component);
  });
});
