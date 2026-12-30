import {describe, expect, it, vi} from 'vitest';

import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {expectedStateReached, reconcile, reconcileRefusedDelete} from './reconcile.js';
import {withPendingUpdate} from '../../../testing/plugin-update.js';

const backend = {routes: {}};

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
    backend,
    ...overrides,
  } as PluginListEntry;
}

describe('reconciling the delete of a refused plugin', () => {
  it('is settled only when the refused list no longer names the plugin', async () => {
    const listRefused = vi.fn()
      .mockResolvedValueOnce([{name: 'old-widget'}])
      .mockResolvedValueOnce([{name: 'other'}]);

    await expect(reconcileRefusedDelete('old-widget', listRefused, {polls: 3, intervalMs: 0})).resolves.toBe('ok');
    expect(listRefused).toHaveBeenCalledTimes(2);
  });

  it('leaves a finishing notice while the plugin is still refused', async () => {
    const listRefused = vi.fn().mockResolvedValue([{name: 'old-widget'}]);

    await expect(reconcileRefusedDelete('old-widget', listRefused, {polls: 2, intervalMs: 0}))
      .resolves.toBe('notice-finishing');
  });
});

describe('plugin lifecycle reconciliation', () => {
  it('recognizes an ambiguous delete once the entry is absent', async () => {
    const listPlugins = vi.fn().mockResolvedValue([]);

    await expect(reconcile({kind: 'delete'}, 'network-tools', listPlugins, {polls: 1, intervalMs: 0}))
      .resolves.toBe('ok');
  });

  it('leaves a finishing notice when the expected state does not arrive in budget', async () => {
    const listPlugins = vi.fn().mockResolvedValue([plugin()]);

    await expect(reconcile({kind: 'disable'}, 'network-tools', listPlugins, {polls: 2, intervalMs: 0}))
      .resolves.toBe('notice-finishing');
    expect(listPlugins).toHaveBeenCalledTimes(2);
  });

  it('never treats a restart as reconciled', async () => {
    const listPlugins = vi.fn();

    await expect(reconcile({kind: 'restart'}, 'network-tools', listPlugins, {polls: 2, intervalMs: 0}))
      .resolves.toBe('outcome-unknown');
    expect(listPlugins).not.toHaveBeenCalled();
  });

  it('matches capability state from operation payload', () => {
    const entry = plugin({
      capabilities: ['persistent-rci-session:write'],
      capabilityGrants: {'persistent-rci-session:write': true},
    });

    expect(expectedStateReached(
      {kind: 'capability', capability: 'persistent-rci-session:write', enabled: true},
      'network-tools',
      [entry],
    )).toBe(true);
    expect(expectedStateReached(
      {kind: 'capability', capability: 'persistent-rci-session:write', enabled: false},
      'network-tools',
      [entry],
    )).toBe(false);
  });

  it.each([
    [{kind: 'deny'} as const, [], true],
    [{kind: 'enable'} as const, [plugin({enabled: true})], true],
    [{kind: 'disable'} as const, [plugin({enabled: false})], true],
    [{kind: 'approve'} as const, [plugin({approval: 'approved'})], true],
    [{kind: 'restart'} as const, [plugin()], false],
  ])('evaluates %o against the refreshed list', (operation, list, expected) => {
    expect(expectedStateReached(operation, 'network-tools', list)).toBe(expected);
  });
});

describe('reconciling a decision about an update', () => {
  const before = plugin({installedAt: '2026-12-13T10:00:00Z'});
  const staged = withPendingUpdate(before);
  const replaced = withPendingUpdate(before, {digest: 'e'.repeat(64)});
  const applied = plugin({installedAt: '2026-12-13T10:05:00Z', version: '1.1.0'});
  const digest = staged.pendingUpdate?.digest;
  const approve = {kind: 'approve', update: digest, installedAt: before.installedAt} as const;

  it('counts a declined update as done once that archive is no longer pending, and not before', () => {
    const decline = {kind: 'deny', update: digest} as const;

    expect(expectedStateReached(decline, 'network-tools', [staged])).toBe(false);
    expect(expectedStateReached(decline, 'network-tools', [before])).toBe(true);
    expect(expectedStateReached(decline, 'network-tools', [replaced])).toBe(true);
  });

  it('counts an approved update as done only when it was applied, not when it was dropped', () => {
    expect(expectedStateReached(approve, 'network-tools', [staged])).toBe(false);
    expect(expectedStateReached(approve, 'network-tools', [applied])).toBe(true);
    // A rollback or startup recovery clears the digest and restores the old record, so its stamp is unchanged.
    expect(expectedStateReached(approve, 'network-tools', [before])).toBe(false);
  });

  it('does not count a deleted plugin as a declined update', () => {
    expect(expectedStateReached({kind: 'deny', update: digest}, 'network-tools', [])).toBe(false);
  });
});
