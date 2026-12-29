import {describe, expect, test} from 'vitest';
import {type RepositoryIndex} from '@mndw/sdk-internal';

import {CliError} from '../errors.js';
import {
  assertNewVersionsAreHigher,
  assertPublicationTransition,
  buildPublishChanges,
  compareRepositoryVersions,
  formatPublishChanges,
  pruneRepositoryVersions,
} from './publish-diff.js';

const VERSION_090: RepositoryIndex['plugins'][number]['versions'][number] = {
  version: '0.9.0',
  mndw: '0.7',
  publishedAt: '2026-12-20T10:00:00Z',
  sourceCommit: '0123456789abcdef0123456789abcdef01234567',
  manifest: {manifestVersion: 1, name: 'sample-widget', version: '0.9.0'},
  texts: {en: {label: 'Sample'}, ru: {label: 'Пример'}},
  archives: {
    any: {
      path: 'archives/sample-widget/0.9.0/sample-widget-0.9.0-any.zip',
      size: 123,
      sha256: 'a'.repeat(64),
    },
  },
};

const BASE_ARCHIVE = {
  path: 'archives/sample-widget/0.9.0/sample-widget-0.9.0-any.zip',
  size: 123,
  sha256: 'a'.repeat(64),
};

function version(versionText: string): RepositoryIndex['plugins'][number]['versions'][number] {
  return {
    ...VERSION_090,
    version: versionText,
    manifest: {...VERSION_090.manifest, version: versionText},
    archives: {
      any: {
        path: `archives/sample-widget/${versionText}/sample-widget-${versionText}-any.zip`,
        size: 123,
        sha256: versionText === '1.0.0' ? 'b'.repeat(64) : 'a'.repeat(64),
      },
    },
  };
}

function index(
  versions: readonly RepositoryIndex['plugins'][number]['versions'][number][] = [VERSION_090],
  serial = 7,
): RepositoryIndex {
  return {
    formatVersion: 1,
    repository: {name: 'Test plugins', homepage: 'https://example.org/plugins/'},
    serial,
    generatedAt: '2026-12-20T10:00:00Z',
    expiresAt: '2027-06-18T10:00:00Z',
    revokedKeys: [],
    plugins: [{
      name: 'sample-widget',
      author: {id: 'a-test', name: 'Test author'},
      source: 'https://example.org/source',
      license: 'MIT',
      versions: [...versions],
    }],
  };
}

describe('repository publish diff', () => {
  test('uses SemVer order and rejects duplicate or non-higher releases', () => {
    expect(compareRepositoryVersions('1.0.0', '1.0.0-rc.2')).toBeGreaterThan(0);
    expect(compareRepositoryVersions('1.0.0-rc.10', '1.0.0-rc.2')).toBeGreaterThan(0);
    expect(() => assertNewVersionsAreHigher(index(), [{plugin: 'sample-widget', version: VERSION_090}]))
      .toThrow('already published');
    expect(() => assertNewVersionsAreHigher(index(), [{plugin: 'sample-widget', version: version('0.8.0')}]))
      .toThrow('not higher');
  });

  test.each([
    ['manifest', {...VERSION_090, manifest: {...VERSION_090.manifest, label: 'Changed'}}],
    ['archive hash', {...VERSION_090, archives: {any: {...BASE_ARCHIVE, sha256: 'f'.repeat(64)}}}],
  ])('refuses a published version with changed %s', (_subject, changedVersion) => {
    const previous = index();
    const next = index([changedVersion], 8);

    expect(() => assertPublicationTransition(previous, next, [])).toThrow('was changed');
  });

  test('refuses a changed author id and an unexpected serial', () => {
    const previous = index();
    const authorChanged = {
      ...previous,
      serial: 8,
      plugins: previous.plugins.map((plugin) => ({...plugin, author: {id: 'a-other', name: 'Other'}})),
    };
    const serialSkipped = {...previous, serial: 9};

    expect(() => assertPublicationTransition(previous, authorChanged, [])).toThrow('author id');
    expect(() => assertPublicationTransition(previous, serialSkipped, [])).toThrow('serial must be 8');
  });

  test('prunes older entries per mndw level and reports add and prune changes', () => {
    const previous = index([version('0.9.0')]);
    const candidate = index([version('0.9.0'), version('1.0.0')], 8);
    const pruned = pruneRepositoryVersions(candidate, 1);
    const changes = buildPublishChanges(previous, pruned.index);
    const text = formatPublishChanges(changes);

    expect(pruned.index.plugins[0]?.versions.map((item) => item.version)).toEqual(['1.0.0']);
    expect(pruned.pruned).toEqual([{plugin: 'sample-widget', version: '0.9.0'}]);
    expect(text).toMatchInlineSnapshot(`
      "+ sample-widget 1.0.0  author: Test author  source: https://example.org/source\n    mndw 0.7; capabilities none; source commit 0123456789abcdef0123456789abcdef01234567; archives:\n    any 123 bytes sha256 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n- sample-widget 0.9.0 pruned"
    `);
    expect(() => assertPublicationTransition(previous, pruned.index, pruned.pruned)).not.toThrow();
  });
});

describe('repository publish diff yanked retention', () => {
  test('keeps yanked versions outside the per-level retention limit', () => {
    const withdrawn = {...version('1.1.0'), yanked: {reason: 'Security issue', security: true}};
    const candidate = index([version('1.0.0'), withdrawn], 8);
    const result = pruneRepositoryVersions(candidate, 1);

    expect(result.index.plugins[0]?.versions.map((item) => item.version)).toEqual(['1.0.0', '1.1.0']);
    expect(result.pruned).toEqual([]);
    expect(buildPublishChanges(candidate, result.index).some((change) => change.kind === 'prune')).toBe(false);
  });

  test('keeps a plugin whose versions are all yanked', () => {
    const versions = [
      {...version('1.0.0'), yanked: {reason: 'Withdrawn', security: false}},
      {...version('1.1.0'), yanked: {reason: 'Withdrawn', security: false}},
    ];
    const result = pruneRepositoryVersions(index(versions), 1);

    expect(result.index.plugins).toHaveLength(1);
    expect(result.index.plugins[0]?.versions.map((item) => item.version)).toEqual(['1.0.0', '1.1.0']);
    expect(result.pruned).toEqual([]);
  });
});

describe('repository publish diff', () => {
  test('refresh preserves version dates, archive content, and manifest content', () => {
    const previous = index();
    const refreshed = index([VERSION_090], 8);

    expect(() => assertPublicationTransition(previous, refreshed, [])).not.toThrow();
    expect(() =>
      assertPublicationTransition(
        previous,
        index([{...VERSION_090, publishedAt: '2027-01-01T10:00:00Z'}], 8),
        [],
      )
    ).toThrow(CliError);
  });
});

describe('repository publish diff display', () => {
  test('shows a signing key change and newly revoked keys', () => {
    const previousKeyId = '492137911bef0773';
    const nextKeyId = '81a0bc23f9541d62';
    const previous = index();
    const next = {...previous, serial: 8, revokedKeys: [previousKeyId]};
    const text = formatPublishChanges(buildPublishChanges(previous, next, {previousKeyId, nextKeyId}));

    expect(text).toMatchInlineSnapshot(`
      "~ signing key: 492137911bef0773 → 81a0bc23f9541d62
      ! revoke key 492137911bef0773"
    `);
  });

  test('shows changed repository name and homepage in the change list', () => {
    const previous = index();
    const next = {...previous, serial: 8, repository: {name: 'Renamed plugins', homepage: 'https://new.example.org/'}};

    expect(formatPublishChanges(buildPublishChanges(previous, next))).toContain(
      '~ repository name: Test plugins → Renamed plugins; homepage: https://example.org/plugins/ → https://new.example.org/',
    );
  });

  test('shows mndw level and capabilities on added versions', () => {
    const original = version('1.0.0');
    const added = {...original, manifest: {...original.manifest, capabilities: ['storage', 'network']}};
    const text = formatPublishChanges(buildPublishChanges(undefined, index([added], 1)));

    expect(text).toContain('mndw 0.7; capabilities storage, network;');
  });
});
