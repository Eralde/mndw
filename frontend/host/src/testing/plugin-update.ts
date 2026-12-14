import type {PluginListEntry, PluginPendingUpdate} from '../runtime/plugin-types.js';

export const UPDATE_DIGEST = 'a'.repeat(64);

/**
 * An approved plugin with a staged update, as `GET /api/mgmt/list` sends it. The staged entry is the new version's
 * projection; `over` replaces fields of the update itself.
 */
export function withPendingUpdate(
  installed: PluginListEntry,
  over: Partial<Omit<PluginPendingUpdate, 'entry'>> & {entry?: Partial<PluginPendingUpdate['entry']>} = {},
): PluginListEntry {
  const {entry: stagedOver, ...rest} = over;
  const {pendingUpdate: _ignored, runtime: _runtime, ...staged} = installed;
  const version = rest.version ?? '1.1.0';

  return {
    ...installed,
    approval: 'approved',
    pendingUpdate: {
      digest: UPDATE_DIGEST,
      version,
      uploadedAt: '2026-12-13T10:00:00Z',
      size: 1843200,
      needsApproval: true,
      changes: {needsApproval: true, backendFiles: true, otherFiles: false},
      ...rest,
      entry: {...staged, version, ...stagedOver} as PluginPendingUpdate['entry'],
    },
  } as PluginListEntry;
}
