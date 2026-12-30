import {describe, expect, it} from 'vitest';
import {PERSISTENT_RCI_CAPABILITIES} from '@mndw/sdk-internal';
import {decodeMgmtList, decodeMgmtListEntry, decodeMgmtRefused} from './mgmt-list-schema.js';

const widgetEntry = {
  name: 'demo',
  type: 'widget',
  version: '1.0.0',
  label: 'Demo',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
  size: {w: 4, h: 2},
};

describe('decodeMgmtRefused', () => {
  const refused = {
    name: 'old-widget',
    version: '1.2.0',
    label: 'Old widget',
    source: 'upload',
    approval: 'approved',
    installedAt: '2026-09-01T09:30:00Z',
    reason: {code: 'invalid', detail: 'manifest contains unknown field "Method"'},
  };

  it('reads the refused plugins of the list answer', () => {
    expect(decodeMgmtRefused({plugins: [], refused: [refused]})).toEqual([refused]);
  });

  it('finds none in an answer without the key, and keeps the plugins from loading them', () => {
    expect(decodeMgmtRefused({plugins: [widgetEntry]})).toEqual([]);
    expect(decodeMgmtList({plugins: [widgetEntry], refused: 'not what the daemon sends'})).toHaveLength(1);
  });

  it('never costs the plugin list: a part or an item that does not decode is left out, the rest is kept', () => {
    expect(decodeMgmtRefused({plugins: [], refused: 'not what the daemon sends'})).toEqual([]);
    expect(decodeMgmtRefused({plugins: [], refused: [{name: 7}, refused, null]})).toEqual([refused]);
  });

  it('takes a source and an approval it does not know: the page does not depend on them', () => {
    const [entry] = decodeMgmtRefused({
      refused: [{name: 'x', source: 'a-later-source', approval: 'a-later-state', reason: {code: 'invalid'}}],
    });

    expect(entry).toMatchObject({name: 'x', source: 'a-later-source', approval: 'a-later-state'});
  });

  it('takes a reason word it does not know, and a record without version or label', () => {
    const [entry] = decodeMgmtRefused({
      refused: [{name: 'x', source: 'upload', approval: 'pending', reason: {code: 'a-later-word'}}],
    });

    expect(entry).toEqual({name: 'x', source: 'upload', approval: 'pending', reason: {code: 'a-later-word'}});
  });
});

describe('decodeMgmtList', () => {
  it('decodes a well-formed widget list entry', () => {
    const entries = decodeMgmtList({plugins: [widgetEntry]});

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({name: 'demo', type: 'widget', source: 'builtin'});
  });

  it('accepts optional installedAt and omits it when absent', () => {
    const installedAt = '2026-09-01T09:30:00Z';
    const withTime = decodeMgmtListEntry({...widgetEntry, installedAt});
    const withoutTime = decodeMgmtListEntry(widgetEntry);

    expect(withTime.installedAt).toBe(installedAt);
    expect(withoutTime).not.toHaveProperty('installedAt');
  });

  it('decodes optional names that a plugin replaces', () => {
    const entry = decodeMgmtListEntry({...widgetEntry, name: 'temperature-widget', renamedFrom: ['cpu-temp-widget']});

    expect(entry.renamedFrom).toEqual(['cpu-temp-widget']);
    expect(decodeMgmtListEntry(widgetEntry)).not.toHaveProperty('renamedFrom');
  });

  it('preserves the optional description and icon path, and omits them when absent', () => {
    const entry = decodeMgmtListEntry({...widgetEntry, description: 'Shows device status.', icon: 'assets/icon.svg'});

    expect(entry.description).toBe('Shows device status.');
    expect(entry.icon).toBe('assets/icon.svg');
    expect(decodeMgmtListEntry(widgetEntry)).not.toHaveProperty('icon');
    expect(() => decodeMgmtListEntry({...widgetEntry, icon: 7})).toThrow();
  });

  it('decodes a page entry with a route', () => {
    const page = {...widgetEntry, type: 'page', route: '/demo', size: undefined};

    delete (page as Record<string, unknown>).size;

    const entries = decodeMgmtList({plugins: [page]});

    expect(entries[0]).toMatchObject({type: 'page', route: '/demo'});
  });

  it('keeps the removal script the approval review names, and omits it when there is none', () => {
    const review = {kind: 'exec', removeCommand: 'backend/remove.sh'};
    const withScript = decodeMgmtListEntry({...widgetEntry, review});
    const withoutScript = decodeMgmtListEntry({...widgetEntry, review: {kind: 'exec'}});

    expect(withScript.review).toEqual(review);
    expect(withoutScript.review).toEqual({kind: 'exec'});
    expect(() => decodeMgmtListEntry({...widgetEntry, review: {kind: 'exec', removeCommand: 1}})).toThrow();
  });

  it('decodes activation blockers and rejects an unknown reason', () => {
    const blocker = {capability: 'persistent-rci-session:write', reason: 'not-granted'};

    expect(decodeMgmtListEntry({...widgetEntry, activationBlockers: [blocker]}).activationBlockers).toEqual([blocker]);
    expect(decodeMgmtListEntry(widgetEntry)).not.toHaveProperty('activationBlockers');
    expect(() => decodeMgmtListEntry({...widgetEntry, activationBlockers: [{...blocker, reason: 'because'}]}))
      .toThrow();
    expect(() =>
      decodeMgmtListEntry({
        ...widgetEntry,
        activationBlockers: [{...blocker, reason: 'prerequisite-unavailable', prerequisite: 'coffee'}],
      })
    ).toThrow();
  });

  it('rejects an unknown source', () => {
    expect(() => decodeMgmtList({plugins: [{...widgetEntry, source: 'evil'}]})).toThrow();
  });

  it('rejects a denied approval value', () => {
    expect(() => decodeMgmtList({plugins: [{...widgetEntry, approval: 'denied'}]})).toThrow();
  });

  it('rejects a widget entry missing size', () => {
    const bad = {...widgetEntry} as Record<string, unknown>;

    delete bad.size;

    expect(() => decodeMgmtList({plugins: [bad]})).toThrow();
  });

  it('rejects a payload without a plugins array', () => {
    expect(() => decodeMgmtList({})).toThrow();
    expect(() => decodeMgmtList({plugins: 'nope'})).toThrow();
  });

  it('accepts partial capability grants, host catalog data, and runtime startedAt', () => {
    const entries = decodeMgmtList({plugins: [{
      ...widgetEntry,
      capabilityGrants: {'persistent-rci-session:read': true},
      catalogBaseUrl: '/catalogs/demo',
      runtime: {
        state: 'unavailable',
        reason: 'backoff',
        restartCount: 0,
        consecutiveFailures: 0,
        startedAt: '2026-08-15T10:00:00Z',
      },
    }]});

    expect(entries[0]?.capabilityGrants).toEqual({'persistent-rci-session:read': true});
    expect(entries[0]?.catalogBaseUrl).toBe('/catalogs/demo');
    expect(entries[0]?.runtime?.startedAt).toBe('2026-08-15T10:00:00Z');
    expect(entries[0]?.runtime).toMatchObject({state: 'unavailable', reason: 'backoff'});
  });

  it('rejects a reason outside the unavailable reasons', () => {
    expect(() =>
      decodeMgmtListEntry({
        ...widgetEntry,
        runtime: {state: 'unavailable', reason: 'stopped', restartCount: 0, consecutiveFailures: 0},
      })
    ).toThrow();
    expect(() =>
      decodeMgmtListEntry({
        ...widgetEntry,
        runtime: {state: 'ready', reason: 'backoff', restartCount: 0, consecutiveFailures: 0},
      })
    ).toThrow();
  });

  it('rejects a supervisor state that is outside the shared backend vocabulary', () => {
    expect(() =>
      decodeMgmtListEntry({
        ...widgetEntry,
        runtime: {state: 'backoff', restartCount: 0, consecutiveFailures: 0},
      })
    ).toThrow();
  });

  it('accepts every SDK persistent RCI capability grant', () => {
    for (const capability of PERSISTENT_RCI_CAPABILITIES) {
      const entries = decodeMgmtList({plugins: [{
        ...widgetEntry,
        capabilityGrants: {[capability]: true},
      }]});

      expect(entries[0]?.capabilityGrants).toEqual({[capability]: true});
    }
  });

  it('rejects persistent capability grants outside the SDK capability set', () => {
    expect(() =>
      decodeMgmtList({plugins: [{
        ...widgetEntry,
        capabilities: ['persistent-rci-session:admin'],
        capabilityGrants: {'persistent-rci-session:admin': true},
      }]})
    ).toThrow();
  });

  it('keeps event declarations separate from persistent capability grants', () => {
    const entries = decodeMgmtList({plugins: [{
      ...widgetEntry,
      capabilities: ['events:wan,wifi,net'],
      capabilityGrants: {},
    }]});

    expect(entries[0]?.capabilities).toEqual(['events:wan,wifi,net']);
    expect(entries[0]?.capabilityGrants).toEqual({});
    expect(() =>
      decodeMgmtList({plugins: [{
        ...widgetEntry,
        capabilityGrants: {'events:wan': true},
      }]})
    ).toThrow();
  });
});

describe('plugin origin', () => {
  it('decodes a repository origin and rejects malformed origin fields', () => {
    const origin = {keyId: '0123456789abcdef', authorId: 'a-7k2m9x', sha256: 'a'.repeat(64)};

    expect(decodeMgmtListEntry({...widgetEntry, source: 'registry', origin}).origin).toEqual(origin);
    expect(
      decodeMgmtListEntry({...widgetEntry, source: 'registry', origin: {...origin, authorName: 'Alpha Team'}}).origin,
    )
      .toEqual({...origin, authorName: 'Alpha Team'});
    expect(() => decodeMgmtListEntry({...widgetEntry, source: 'registry', origin: {...origin, authorName: 7}}))
      .toThrow();
    expect(decodeMgmtListEntry(widgetEntry)).not.toHaveProperty('origin');
    expect(decodeMgmtListEntry({...widgetEntry, source: 'registry'})).not.toHaveProperty('origin');
    expect(() => decodeMgmtListEntry({...widgetEntry, origin})).toThrow();
    expect(() => decodeMgmtListEntry({...widgetEntry, source: 'registry', origin: {...origin, keyId: 'bad'}}))
      .toThrow();
    expect(() =>
      decodeMgmtListEntry({...widgetEntry, source: 'registry', origin: {...origin, authorId: 'author/../team'}})
    ).toThrow();
    expect(() => decodeMgmtListEntry({...widgetEntry, source: 'registry', origin: {...origin, sha256: 'bad'}}))
      .toThrow();
  });
});

describe('decodeMgmtListEntry', () => {
  it('decodes a single list-shaped mutation response', () => {
    expect(decodeMgmtListEntry(widgetEntry)).toMatchObject({name: 'demo', type: 'widget'});
  });

  it('decodes an entry when optional lock is absent', () => {
    expect(decodeMgmtListEntry(widgetEntry)).not.toHaveProperty('lock');
  });

  it('preserves an optional plugin lock', () => {
    const lock = {sdkVersion: '1.0.0', sharedDependencies: {rxjs: '7.8.2'}};

    expect(decodeMgmtListEntry({...widgetEntry, lock}).lock).toEqual(lock);
  });

  it('rejects malformed single-entry responses', () => {
    expect(() => decodeMgmtListEntry({...widgetEntry, backend: null})).toThrow();
  });
});

describe('pendingUpdate', () => {
  const digest = 'b'.repeat(64);
  const stagedUpdate = {
    digest,
    version: '1.1.0',
    uploadedAt: '2026-12-13T10:00:00Z',
    size: 2048,
    needsApproval: true,
    changes: {
      needsApproval: true,
      backendFiles: true,
      otherFiles: false,
      backendSettings: ['command'],
      addedCapabilities: ['exec:./probe'],
    },
    entry: {...widgetEntry, version: '1.1.0', source: 'upload'},
  };

  it('decodes a staged update with the daemon omitting empty capability lists', () => {
    const decoded = decodeMgmtListEntry({...widgetEntry, pendingUpdate: stagedUpdate});

    expect(decoded.pendingUpdate).toMatchObject({digest, version: '1.1.0', size: 2048});
    expect(decoded.pendingUpdate?.changes.removedCapabilities).toBeUndefined();
    expect(decoded.pendingUpdate?.entry.version).toBe('1.1.0');
    expect(decodeMgmtListEntry(widgetEntry)).not.toHaveProperty('pendingUpdate');
  });

  it('decodes the author and source flags and treats them as absent when the daemon omits them', () => {
    const flagged = {...stagedUpdate, changes: {...stagedUpdate.changes, authorChanged: true, sourceChanged: true}};

    expect(decodeMgmtListEntry({...widgetEntry, pendingUpdate: flagged}).pendingUpdate?.changes).toMatchObject({
      authorChanged: true,
      sourceChanged: true,
    });
    expect(decodeMgmtListEntry({...widgetEntry, pendingUpdate: stagedUpdate}).pendingUpdate?.changes)
      .not.toHaveProperty('authorChanged');
    expect(() =>
      decodeMgmtListEntry({...widgetEntry, pendingUpdate: {
        ...stagedUpdate,
        changes: {...stagedUpdate.changes, authorChanged: 'yes'},
      }})
    ).toThrow();
  });

  it('decodes staged repository origin only with registry source', () => {
    const origin = {keyId: '0123456789abcdef', authorId: 'a-7k2m9x', sha256: 'a'.repeat(64)};
    const registryEntry = {...stagedUpdate.entry, source: 'registry', origin};
    const pendingUpdate = {...stagedUpdate, entry: registryEntry};

    expect(decodeMgmtListEntry({...widgetEntry, pendingUpdate}).pendingUpdate?.entry.origin).toEqual(origin);
    expect(() =>
      decodeMgmtListEntry({...widgetEntry, pendingUpdate: {
        ...pendingUpdate,
        entry: {...registryEntry, source: 'upload'},
      }})
    ).toThrow();
  });

  it.each([
    ['a digest that is not 64 hex characters', {...stagedUpdate, digest: 'abc'}],
    ['a missing size', {...stagedUpdate, size: undefined}],
    ['changes without the backend flag', {...stagedUpdate, changes: {needsApproval: true, otherFiles: false}}],
    ['a staged entry that is not a list entry', {...stagedUpdate, entry: {name: 'demo'}}],
  ])('rejects %s', (_label, pendingUpdate) => {
    expect(() => decodeMgmtListEntry({...widgetEntry, pendingUpdate})).toThrow();
  });
});

describe('repository data on a list entry', () => {
  const origin = {keyId: '0123456789abcdef', authorId: 'a-7k2m9x', sha256: 'a'.repeat(64)};
  const registryEntry = {...widgetEntry, source: 'registry', origin};

  it('decodes the offered update and the withdrawn mark, and omits them when absent', () => {
    const repositoryUpdate = {version: '1.1.0', reviewRequired: true, reasons: ['capabilities', 'a-newer-word']};
    const withdrawn = {reason: 'Corrupts the saved settings', security: false};
    const decoded = decodeMgmtListEntry({...registryEntry, repositoryUpdate, withdrawn});

    expect(decoded.repositoryUpdate).toEqual(repositoryUpdate);
    expect(decoded.withdrawn).toEqual(withdrawn);
    expect(decodeMgmtListEntry(registryEntry)).not.toHaveProperty('repositoryUpdate');
    expect(decodeMgmtListEntry(registryEntry)).not.toHaveProperty('withdrawn');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an update without reviewRequired', {repositoryUpdate: {version: '1.1.0'}}],
    ['an update with a non-boolean reviewRequired', {repositoryUpdate: {version: '1.1.0', reviewRequired: 'yes'}}],
    ['a withdrawn mark without security', {withdrawn: {reason: 'Broken'}}],
    ['a withdrawn mark with an empty reason', {withdrawn: {reason: '', security: true}}],
    ['an update on a plugin that is not from a repository', {source: 'upload', origin: undefined, repositoryUpdate: {
      version: '1.1.0',
      reviewRequired: false,
    }}],
  ])('refuses %s', (_defect, change) => {
    expect(() => decodeMgmtListEntry({...registryEntry, ...change})).toThrow();
  });
});
