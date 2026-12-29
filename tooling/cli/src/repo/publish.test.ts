import {existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterAll, afterEach, describe, expect, test, vi} from 'vitest';

import {encryptRepositorySecretKey} from './key-file.js';
import {createPublishSigner, publishRepository, validateNextIndex} from './publish.js';
import {zipFiles} from './test-helpers.js';
import {createUsignKeyPair, parseUsignPublicKey, publicKeyFile, signUsignMessage} from './usign.js';
import {verifyRepository} from './verify.js';

const TEST_KEY = createUsignKeyPair();
const TEST_PUBLIC = publicKeyFile(TEST_KEY.publicKey);
const SOURCE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const PASSPHRASE = 'generated-test-passphrase';
const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mndw-repo-publish-'));

  directories.push(directory);

  return directory;
}

function writeSiteConfig(
  root: string,
  options: {readonly keepPerLevel?: number; readonly authorId?: string} = {},
): void {
  writeFileSync(
    join(root, 'mndw-repo.json'),
    JSON.stringify({
      name: 'Test plugins',
      homepage: 'https://example.org/plugins/',
      keepPerLevel: options.keepPerLevel ?? 1,
      plugins: {
        'sample-widget': {
          author: {id: options.authorId ?? 'a-test', name: 'Test author'},
          source: 'https://example.org/source',
          license: 'MIT',
        },
      },
    }),
  );
}

function archiveBytes(version: string, label = 'Sample', nestedRouteDepth = 0): Buffer {
  const manifest: Record<string, unknown> = {
    manifestVersion: 1,
    name: 'sample-widget',
    version,
    type: 'widget',
    label,
    description: 'Sample plugin',
    entry: 'index.js',
    i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
    size: {w: 4, h: 4},
  };

  if (nestedRouteDepth > 0) {
    let extension: unknown = 'value';

    for (let index = 0; index < nestedRouteDepth; index += 1) {
      extension = [extension];
    }

    manifest.backend = {
      kind: 'service',
      protocolVersion: 1,
      command: 'backend/server',
      routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state', extension}],
    };
  }

  const catalog = (localeLabel: string): string => JSON.stringify({manifest: {label: localeLabel}});

  return Buffer.from(zipFiles({
    'manifest.json': JSON.stringify(manifest),
    'mndw.lock.json': JSON.stringify({
      lockVersion: 1,
      plugin: {name: 'sample-widget', version},
      framework: 'svelte',
      sdkVersion: '0.7.0',
      sharedDependencies: {},
    }),
    'mndw-artifact.json': JSON.stringify({
      schemaVersion: 1,
      plugin: 'sample-widget',
      entry: 'index.js',
      staticBackends: [],
    }),
    'index.js': 'export {};',
    ...(nestedRouteDepth > 0 ? {'backend/server': '#!/bin/sh\nexit 0\n'} : {}),
    'i18n/en.json': catalog(label),
    'i18n/ru.json': catalog('Пример'),
  }));
}

function writeArchive(root: string, version: string, label = 'Sample', nestedRouteDepth = 0): string {
  const archivePath = join(root, `sample-widget-${version}-any.zip`);

  writeFileSync(archivePath, archiveBytes(version, label, nestedRouteDepth));

  return archivePath;
}

const NOW = new Date('2026-12-20T10:00:00.000Z');

function dependencies(options: {
  readonly confirm?: boolean;
  readonly now?: Date;
  readonly publicKey?: string;
  readonly secretKey?: Buffer;
  readonly sign?: (bytes: Uint8Array) => string;
  readonly rename?: (source: string, target: string) => void;
} = {}) {
  return {
    publicKey: options.publicKey ?? TEST_PUBLIC,
    confirm: (): Promise<boolean> => Promise.resolve(options.confirm ?? true),
    sign: (bytes: Uint8Array): Promise<string> =>
      Promise.resolve(
        (options.sign ?? ((value) => signUsignMessage(value, options.secretKey ?? TEST_KEY.secretKey)))(bytes),
      ),
    now: () => options.now ?? NOW,
    ...(options.rename === undefined ? {} : {rename: options.rename}),
  };
}

async function publishVersion(root: string, version: string, options: Parameters<typeof dependencies>[0] = {}) {
  const archive = writeArchive(root, version);

  return publishRepository({site: root, add: [archive], sourceCommit: SOURCE_COMMIT}, dependencies(options));
}

async function firstPublication(root: string): Promise<void> {
  writeSiteConfig(root);
  await publishVersion(root, '1.0.0');
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

afterAll(() => {
  TEST_KEY.secretKey.fill(0);
});

describe('repository publish', () => {
  test('writes and verifies a first publication from local archive bytes', async () => {
    const root = tempDirectory();

    writeSiteConfig(root);

    const result = await publishRepository(
      {
        site: root,
        add: [writeArchive(root, '1.0.0')],
        sourceCommit: SOURCE_COMMIT,
      },
      dependencies(),
    );

    expect(result).toMatchObject({published: true, firstPublication: true, serial: 1});
    await expect(verifyRepository(root, TEST_PUBLIC)).resolves.toMatchObject({
      repositoryName: 'Test plugins',
      pluginCount: 1,
      versionCount: 1,
      archiveCount: 1,
    });
    expect(readFileSync(join(root, 'index.json'), 'utf8')).toContain('"serial": 1');
    expect(existsSync(join(root, 'plugins', 'sample-widget', 'index.html'))).toBe(true);
  });

  test('answering no writes nothing and does not request the signing key', async () => {
    const root = tempDirectory();

    writeSiteConfig(root);

    const archive = writeArchive(root, '1.0.0');
    let signed = false;
    const result = await publishRepository(
      {site: root, add: [archive], sourceCommit: SOURCE_COMMIT},
      dependencies({
        confirm: false,
        sign: () => {
          signed = true;

          return '';
        },
      }),
    );

    expect(result.published).toBe(false);
    expect(signed).toBe(false);
    expect(existsSync(join(root, 'index.json'))).toBe(false);
    expect(existsSync(join(root, 'index.json.sig'))).toBe(false);
    expect(existsSync(join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip'))).toBe(false);
  });
});

describe('repository publish validation', () => {
  test('checks the finished index depth before asking for confirmation or signing', async () => {
    const root = tempDirectory();
    const confirm = vi.fn(() => Promise.resolve(true));
    const sign = vi.fn(() => Promise.resolve('must not sign'));

    writeSiteConfig(root);

    await expect(publishRepository(
      {
        site: root,
        add: [writeArchive(root, '1.0.0', 'Sample', 252)],
        sourceCommit: SOURCE_COMMIT,
      },
      {
        ...dependencies(),
        confirm,
        sign,
      },
    )).rejects.toThrow('Generated repository index is not valid JSON');

    expect(confirm).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  test('refuses a version that would be pruned in the same first publication before confirmation', async () => {
    const root = tempDirectory();
    const archives = [writeArchive(root, '1.0.0'), writeArchive(root, '1.1.0')];
    const confirm = vi.fn(() => Promise.resolve(true));
    const sign = vi.fn(() => Promise.resolve('must not sign'));

    writeSiteConfig(root);

    await expect(publishRepository(
      {site: root, add: archives, sourceCommit: SOURCE_COMMIT},
      {
        ...dependencies(),
        confirm,
        sign,
      },
    )).rejects.toThrow('sample-widget 1.0.0 would be pruned immediately');

    expect(confirm).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'index.json'))).toBe(false);
    expect(existsSync(join(root, 'index.json.sig'))).toBe(false);
    expect(existsSync(join(root, 'archives'))).toBe(false);
  });

  test('rejects a wrong generated signature before writing new archives', async () => {
    const root = tempDirectory();
    const otherKey = createUsignKeyPair();

    writeSiteConfig(root);

    try {
      await expect(publishRepository(
        {
          site: root,
          add: [writeArchive(root, '1.0.0')],
          sourceCommit: SOURCE_COMMIT,
        },
        dependencies({sign: (bytes) => signUsignMessage(bytes, otherKey.secretKey)}),
      ))
        .rejects.toThrow('Could not verify generated repository signature');

      expect(existsSync(join(root, 'archives'))).toBe(false);
      expect(existsSync(join(root, 'index.json'))).toBe(false);
      expect(existsSync(join(root, 'index.json.sig'))).toBe(false);
    } finally {
      otherKey.secretKey.fill(0);
    }
  });

  test('prints the first generated schema issue with its path', () => {
    expect(() =>
      validateNextIndex({
        formatVersion: 1,
        repository: {name: 'Test plugins', homepage: 'https://example.org/plugins/'},
        serial: 0,
        generatedAt: '2026-12-20T10:00:00Z',
        expiresAt: '2027-06-18T10:00:00Z',
        revokedKeys: [],
        plugins: [],
      })
    ).toThrow('Generated repository index did not pass schema validation at serial:');
  });
});

describe('repository publish history', () => {
  test('refuses duplicate and non-higher releases before asking to publish', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishVersion(root, '1.0.0')).rejects.toThrow('already published');
    await expect(publishVersion(root, '0.9.0')).rejects.toThrow('not higher');
  });

  test('refuses a changed author id before asking to publish', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const before = readFileSync(join(root, 'index.json'));

    writeSiteConfig(root, {authorId: 'a-other'});

    const archive = writeArchive(root, '1.1.0');

    await expect(publishRepository({site: root, add: [archive], sourceCommit: SOURCE_COMMIT}, dependencies()))
      .rejects.toThrow('author id');
    expect(readFileSync(join(root, 'index.json'))).toEqual(before);
  });
});

describe('repository publish write failures', () => {
  test('a failed index rename restores the old index and signature pair', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const oldIndex = readFileSync(join(root, 'index.json'));
    const oldSignature = readFileSync(join(root, 'index.json.sig'));
    let fail = true;
    const archive = writeArchive(root, '1.1.0');
    const rename = (source: string, target: string): void => {
      if (fail && target === join(root, 'index.json')) {
        fail = false;
        throw new Error('injected rename failure');
      }

      renameSync(source, target);
    };

    await expect(publishRepository({site: root, add: [archive], sourceCommit: SOURCE_COMMIT}, dependencies({rename})))
      .rejects.toThrow('Could not write repository file index.json');
    expect(readFileSync(join(root, 'index.json'))).toEqual(oldIndex);
    expect(readFileSync(join(root, 'index.json.sig'))).toEqual(oldSignature);
  });
});

describe('repository publish staging failures', () => {
  test('a failed page write removes only this run archive and keeps the old pair', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const oldIndex = readFileSync(join(root, 'index.json'));
    const oldSignature = readFileSync(join(root, 'index.json.sig'));
    const archive = writeArchive(root, '1.1.0');
    const newPublishedArchive = join(root, 'archives', 'sample-widget', '1.1.0', 'sample-widget-1.1.0-any.zip');
    const rename = (source: string, target: string): void => {
      if (target === join(root, 'index.html')) {
        throw new Error('injected page rename failure');
      }

      renameSync(source, target);
    };

    await expect(publishRepository({site: root, add: [archive], sourceCommit: SOURCE_COMMIT}, dependencies({rename})))
      .rejects.toThrow('old index and signature kept');
    expect(readFileSync(join(root, 'index.json'))).toEqual(oldIndex);
    expect(readFileSync(join(root, 'index.json.sig'))).toEqual(oldSignature);
    expect(existsSync(newPublishedArchive)).toBe(false);
  });

  test('a failed first publication leaves no pair and removes this run archive', async () => {
    const root = tempDirectory();

    writeSiteConfig(root);

    const archive = writeArchive(root, '1.0.0');
    const publishedArchive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');
    const rename = (source: string, target: string): void => {
      if (target === join(root, 'index.html')) {
        throw new Error('injected page rename failure');
      }

      renameSync(source, target);
    };

    await expect(publishRepository({site: root, add: [archive], sourceCommit: SOURCE_COMMIT}, dependencies({rename})))
      .rejects.toThrow('no index/signature pair was published');
    expect(existsSync(join(root, 'index.json'))).toBe(false);
    expect(existsSync(join(root, 'index.json.sig'))).toBe(false);
    expect(existsSync(publishedArchive)).toBe(false);
  });
});

describe('repository publish refresh and pruning', () => {
  test('refresh keeps plugins and versions, increments serial, and renews dates', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const old = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      serial: number;
      generatedAt: string;
      expiresAt: string;
      plugins: Array<{versions: Array<{publishedAt: string}>}>;
    };
    const result = await publishRepository(
      {site: root, refresh: true},
      dependencies({
        now: new Date('2027-01-01T10:00:00.000Z'),
      }),
    );
    const refreshed = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as typeof old;

    expect(result.serial).toBe(old.serial + 1);
    expect(refreshed.plugins).toHaveLength(1);
    expect(refreshed.plugins[0]?.versions).toHaveLength(1);
    expect(refreshed.generatedAt).not.toBe(old.generatedAt);
    expect(refreshed.expiresAt).not.toBe(old.expiresAt);
    expect(refreshed.plugins[0]?.versions[0]?.publishedAt).toBe(old.plugins[0]?.versions[0]?.publishedAt);
    await expect(verifyRepository(root, TEST_PUBLIC)).resolves.toMatchObject({versionCount: 1, archiveCount: 1});
  });

  test('pruning removes old entries and archives while publishing the new version', async () => {
    const root = tempDirectory();

    writeSiteConfig(root);
    await publishVersion(root, '1.0.0');

    const oldArchive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');
    const result = await publishVersion(root, '1.1.0');
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      plugins: Array<{versions: Array<{version: string}>}>;
    };

    expect(result.changeText).toContain('+ sample-widget 1.1.0');
    expect(result.changeText).toContain('- sample-widget 1.0.0 pruned');
    expect(index.plugins[0]?.versions.map((version) => version.version)).toEqual(['1.1.0']);
    expect(existsSync(oldArchive)).toBe(false);
    await expect(verifyRepository(root, TEST_PUBLIC)).resolves.toMatchObject({versionCount: 1, archiveCount: 1});
  });

  test('validates new archives from the local folder even when archiveBase points elsewhere', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      repository: Record<string, unknown> & {name: string; homepage: string};
    } & Record<string, unknown>;

    index.repository = {...index.repository, archiveBase: 'https://example.org/cdn/'};

    const indexBytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);

    writeFileSync(join(root, 'index.json'), indexBytes);
    writeFileSync(join(root, 'index.json.sig'), signUsignMessage(indexBytes, TEST_KEY.secretKey));

    const result = await publishVersion(root, '1.1.0');

    expect(result.published).toBe(true);
    expect(readFileSync(join(root, 'index.json'), 'utf8')).toContain('https://example.org/cdn/');
  });
});

describe('repository publish yank', () => {
  test('writes the yank mark and produces a verifiable next serial', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const result = await publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Unsupported release', security: false}},
      dependencies(),
    );
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      serial: number;
      plugins: Array<{versions: Array<{version: string; yanked?: {reason: string; security: boolean}}>}>;
    };

    expect(result).toMatchObject({published: true, serial: 2});
    expect(index.plugins[0]?.versions[0]?.yanked).toEqual({reason: 'Unsupported release', security: false});
    await expect(verifyRepository(root, TEST_PUBLIC)).resolves.toMatchObject({versionCount: 1, archiveCount: 1});
  });

  test('prints the yank line in the change list', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const result = await publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Unsupported release', security: false}},
      dependencies(),
    );

    expect(result.changeText).toContain('! sample-widget 1.0.0 yanked: Unsupported release');
  });

  test('renders the security notice above plugin details', async () => {
    const root = tempDirectory();

    await firstPublication(root);
    await publishRepository(
      {site: root,
        yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Archive exposed a token', security: true}},
      dependencies(),
    );

    const page = readFileSync(join(root, 'plugins', 'sample-widget', 'index.html'), 'utf8');

    expect(page).toContain('Version 1.0.0 was withdrawn for a security reason: Archive exposed a token.');
    expect(page.indexOf('was withdrawn for a security reason')).toBeLessThan(page.indexOf('<dl>'));
  });
});

describe('repository publish yank validation', () => {
  test('refuses an unknown version before asking for publication', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '9.9.9', reason: 'Unknown release', security: false}},
      dependencies({confirm: false}),
    )).rejects.toThrow('Cannot yank unknown version sample-widget@9.9.9');
  });

  test('refuses a version that has already been yanked', async () => {
    const root = tempDirectory();

    await firstPublication(root);
    await publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Unsupported release', security: false}},
      dependencies(),
    );

    await expect(publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Second reason', security: false}},
      dependencies(),
    )).rejects.toThrow('Version sample-widget@1.0.0 is already yanked');
  });

  test('refuses an empty reason', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: '', security: false}},
      dependencies(),
    )).rejects.toThrow('Yank reason must contain 1 to 500 characters');
  });

  test('refuses a multi-line reason', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishRepository(
      {site: root,
        yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'First line\nSecond line', security: false}},
      dependencies(),
    )).rejects.toThrow('Yank reason must be one line');
  });

  test('refuses a reason longer than 500 characters', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'x'.repeat(501), security: false}},
      dependencies(),
    )).rejects.toThrow('Yank reason must contain 1 to 500 characters');
  });
});

describe('repository publish yank archive retention', () => {
  test('keeps the yanked archive on disk when site retention settings have changed', async () => {
    const root = tempDirectory();
    const oldArchive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');

    writeSiteConfig(root, {keepPerLevel: 2});
    await publishVersion(root, '1.0.0');
    await publishVersion(root, '1.1.0');
    writeSiteConfig(root, {keepPerLevel: 1});

    await publishRepository(
      {site: root,
        yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Still needed by installed devices',
          security: false}},
      dependencies(),
    );

    expect(existsSync(oldArchive)).toBe(true);
  });
});

describe('repository publish yank archive cleanup after add', () => {
  test('keeps the yank notice after publishing a fix and removes the withdrawn archive', async () => {
    const root = tempDirectory();
    const oldArchive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');

    await firstPublication(root);
    await publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Exposes a token', security: true}},
      dependencies(),
    );

    const indexAfterYank = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      plugins: Array<{
        versions: Array<{
          version: string;
          yanked?: {reason: string; security: boolean};
          archives: Record<string, {path: string; size: number; sha256: string}>;
        }>;
      }>;
    };
    const withdrawnVersion = indexAfterYank.plugins[0]?.versions.find((item) => item.version === '1.0.0');

    expect(existsSync(oldArchive)).toBe(true);

    const result = await publishRepository(
      {site: root, add: [writeArchive(root, '1.1.0')], sourceCommit: SOURCE_COMMIT},
      dependencies(),
    );
    const nextIndex = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as typeof indexAfterYank;

    expect(nextIndex.plugins[0]?.versions.map((item) => item.version)).toEqual(['1.0.0', '1.1.0']);
    expect(nextIndex.plugins[0]?.versions.find((item) => item.version === '1.0.0')).toEqual(withdrawnVersion);
    expect(withdrawnVersion?.yanked).toEqual({reason: 'Exposes a token', security: true});
    expect(result.changeText).not.toContain('- sample-widget 1.0.0 pruned');
    expect(existsSync(oldArchive)).toBe(false);
    expect(readFileSync(join(root, 'plugins', 'sample-widget', 'index.html'), 'utf8'))
      .toContain('Version 1.0.0 was withdrawn for a security reason: Exposes a token.');
    await expect(verifyRepository(root, TEST_PUBLIC)).resolves.toMatchObject({
      versionCount: 2,
      archiveCount: 2,
      missingYankedArchiveCount: 1,
    });
  });
});

describe('repository publish yank archive cleanup on refresh', () => {
  test('refresh removes yanked archives without changing their index records', async () => {
    const root = tempDirectory();
    const oldArchive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');

    await firstPublication(root);
    await publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Withdrawn release', security: false}},
      dependencies(),
    );

    const indexAfterYank = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      plugins: Array<{
        versions: Array<{
          version: string;
          archives: Record<string, {path: string; size: number; sha256: string}>;
        }>;
      }>;
    };
    const archiveRecord = indexAfterYank.plugins[0]?.versions.find((item) => item.version === '1.0.0')?.archives;

    await publishRepository({site: root, refresh: true}, dependencies());

    const refreshedIndex = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as typeof indexAfterYank;

    expect(existsSync(oldArchive)).toBe(false);
    expect(refreshedIndex.plugins[0]?.versions.find((item) => item.version === '1.0.0')?.archives).toEqual(
      archiveRecord,
    );

    await expect(publishRepository({site: root, refresh: true}, dependencies())).resolves.toMatchObject({
      published: true,
    });
    expect(existsSync(oldArchive)).toBe(false);
  });
});

describe('repository publish archive presence', () => {
  test('refuses a missing archive for a version that is not yanked', async () => {
    const root = tempDirectory();
    const archive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');

    await firstPublication(root);
    rmSync(archive, {force: true});

    await expect(publishRepository({site: root, refresh: true}, dependencies()))
      .rejects.toThrow('Archive sample-widget@1.0.0 (any) is missing');
  });
});

describe('repository publish yank with missing archives', () => {
  test('publishes a yank when its archive is already gone', async () => {
    const root = tempDirectory();
    const archive = join(root, 'archives', 'sample-widget', '1.0.0', 'sample-widget-1.0.0-any.zip');

    await firstPublication(root);
    rmSync(archive, {force: true});

    await expect(publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Withdrawn release', security: true}},
      dependencies(),
    )).resolves.toMatchObject({published: true});

    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      plugins: Array<{versions: Array<{version: string; yanked?: {reason: string; security: boolean}}>}>;
    };

    expect(index.plugins[0]?.versions.find((item) => item.version === '1.0.0')?.yanked)
      .toEqual({reason: 'Withdrawn release', security: true});
  });

  test('publishes a yank when another version archive is missing', async () => {
    const root = tempDirectory();
    const otherArchive = join(root, 'archives', 'sample-widget', '1.1.0', 'sample-widget-1.1.0-any.zip');

    writeSiteConfig(root, {keepPerLevel: 2});
    await publishVersion(root, '1.0.0');
    await publishVersion(root, '1.1.0');
    rmSync(otherArchive, {force: true});

    await expect(publishRepository(
      {site: root, yank: {plugin: 'sample-widget', version: '1.0.0', reason: 'Withdrawn release', security: true}},
      dependencies(),
    )).resolves.toMatchObject({published: true});
  });
});

describe('repository publish key rotation', () => {
  test('uses the previous key to verify a published index and signs the next index with the new key', async () => {
    const root = tempDirectory();
    const nextKey = createUsignKeyPair();
    const nextPublic = publicKeyFile(nextKey.publicKey);

    try {
      await firstPublication(root);

      const result = await publishRepository(
        {site: root, refresh: true, previousPublicKey: TEST_PUBLIC},
        dependencies({publicKey: nextPublic, secretKey: nextKey.secretKey}),
      );

      expect(result.changeText).toContain(`~ signing key: ${TEST_KEY.keyId} → ${nextKey.keyId}`);
      await expect(verifyRepository(root, nextPublic)).resolves.toMatchObject({keyId: nextKey.keyId});
    } finally {
      nextKey.secretKey.fill(0);
    }
  });

  test('refuses a new signing key without the previous public key', async () => {
    const root = tempDirectory();
    const nextKey = createUsignKeyPair();

    try {
      await firstPublication(root);

      await expect(publishRepository(
        {site: root, refresh: true},
        dependencies({publicKey: publicKeyFile(nextKey.publicKey), secretKey: nextKey.secretKey}),
      )).rejects.toThrow(`Published index is signed by key ${TEST_KEY.keyId}; pass --previous-public-key`);
    } finally {
      nextKey.secretKey.fill(0);
    }
  });

  test('refuses the signing key as the previous public key', async () => {
    await expect(publishRepository(
      {site: tempDirectory(), refresh: true, previousPublicKey: TEST_PUBLIC},
      dependencies(),
    )).rejects.toThrow('--previous-public-key must differ from --public-key');
  });
});

describe('repository publish previous key validation', () => {
  test('names the published signer when the previous public key does not match', async () => {
    const root = tempDirectory();
    const nextKey = createUsignKeyPair();
    const wrongPreviousKey = createUsignKeyPair();

    try {
      await firstPublication(root);

      await expect(publishRepository(
        {
          site: root,
          refresh: true,
          previousPublicKey: publicKeyFile(wrongPreviousKey.publicKey),
        },
        dependencies({publicKey: publicKeyFile(nextKey.publicKey), secretKey: nextKey.secretKey}),
      )).rejects.toThrow(
        `Published index is signed by key ${TEST_KEY.keyId}, which does not match --previous-public-key`,
      );
    } finally {
      nextKey.secretKey.fill(0);
      wrongPreviousKey.secretKey.fill(0);
    }
  });

  test('requires a published index when the previous public key is provided', async () => {
    const root = tempDirectory();
    const previousKey = createUsignKeyPair();

    try {
      writeSiteConfig(root);

      await expect(publishRepository(
        {
          site: root,
          add: [writeArchive(root, '1.0.0')],
          sourceCommit: SOURCE_COMMIT,
          previousPublicKey: publicKeyFile(previousKey.publicKey),
        },
        dependencies(),
      )).rejects.toThrow('--previous-public-key needs a published index in the site folder');
    } finally {
      previousKey.secretKey.fill(0);
    }
  });
});

describe('repository publish key revocation', () => {
  test('keeps revoked keys on later publications and does not verify an old-key signature', async () => {
    const root = tempDirectory();
    const nextKey = createUsignKeyPair();
    const nextPublic = publicKeyFile(nextKey.publicKey);

    try {
      await firstPublication(root);

      const result = await publishRepository(
        {site: root, refresh: true, previousPublicKey: TEST_PUBLIC, revoke: [TEST_KEY.keyId]},
        dependencies({publicKey: nextPublic, secretKey: nextKey.secretKey}),
      );
      const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {revokedKeys: string[]};

      expect(index.revokedKeys).toEqual([TEST_KEY.keyId]);
      expect(result.changeText).toContain(`! revoke key ${TEST_KEY.keyId}`);
      await expect(verifyRepository(root, nextPublic)).resolves.toMatchObject({keyId: nextKey.keyId});
      await expect(verifyRepository(root, TEST_PUBLIC)).rejects.toThrow('Repository signature uses an unknown key');

      await publishRepository(
        {site: root, refresh: true},
        dependencies({publicKey: nextPublic, secretKey: nextKey.secretKey}),
      );

      const refreshedIndex = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {revokedKeys: string[]};

      expect(refreshedIndex.revokedKeys).toEqual([TEST_KEY.keyId]);
    } finally {
      nextKey.secretKey.fill(0);
    }
  });
});

describe('repository publish revoked signer', () => {
  test('refuses when the published index already revokes the signing key', async () => {
    const root = tempDirectory();
    const nextKey = createUsignKeyPair();
    const nextPublic = publicKeyFile(nextKey.publicKey);

    try {
      await firstPublication(root);

      const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
        revokedKeys: string[];
      } & Record<string, unknown>;
      const indexBytes = Buffer.from(`${JSON.stringify({...index, revokedKeys: [nextKey.keyId]}, null, 2)}\n`);

      writeFileSync(join(root, 'index.json'), indexBytes);
      writeFileSync(join(root, 'index.json.sig'), signUsignMessage(indexBytes, TEST_KEY.secretKey));

      await expect(publishRepository(
        {site: root, refresh: true, previousPublicKey: TEST_PUBLIC},
        dependencies({publicKey: nextPublic, secretKey: nextKey.secretKey}),
      )).rejects.toThrow(`The published index already revokes signing key ${nextKey.keyId}`);
    } finally {
      nextKey.secretKey.fill(0);
    }
  });

  test('refuses to revoke the signing key', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishRepository(
      {site: root, refresh: true, revoke: [TEST_KEY.keyId]},
      dependencies(),
    )).rejects.toThrow('Cannot revoke the signing key');
  });

  test('refuses a malformed revoked key id', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    await expect(publishRepository(
      {site: root, refresh: true, revoke: ['not-a-key-id']},
      dependencies(),
    )).rejects.toThrow('Invalid revoked key id: not-a-key-id');
  });
});

describe('published index compatibility', () => {
  test('refuses unknown fields anywhere in a published index before confirmation', async () => {
    const root = tempDirectory();

    await firstPublication(root);

    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as Record<string, unknown>;
    const plugins = index.plugins as Array<Record<string, unknown>>;
    const plugin = plugins[0];
    const versions = plugin?.versions as Array<Record<string, unknown>>;
    const version = versions[0];
    const archives = version?.archives as Record<string, Record<string, unknown>>;

    index.futureRootField = 'preserve me';

    if (plugin !== undefined) {
      plugin.futurePluginField = 'preserve me';
    }

    if (version !== undefined) {
      version.futureVersionField = 'preserve me';
    }

    if (archives.any !== undefined) {
      archives.any.futureArchiveField = 'preserve me';
    }

    const indexBytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);

    writeFileSync(join(root, 'index.json'), indexBytes);
    writeFileSync(join(root, 'index.json.sig'), signUsignMessage(indexBytes, TEST_KEY.secretKey));

    let prompted = false;
    const deps = dependencies();

    await expect(publishRepository(
      {site: root, refresh: true},
      {
        ...deps,
        confirm: () => {
          prompted = true;

          return Promise.resolve(true);
        },
      },
    )).rejects.toThrow('written by a newer mndw; update the CLI');

    expect(prompted).toBe(false);
    expect(readFileSync(join(root, 'index.json'))).toEqual(indexBytes);
  });
});

describe('repository publish key matching', () => {
  test('refuses a public key id mismatch before decrypting the secret key', async () => {
    const secretPair = createUsignKeyPair();
    const otherPair = createUsignKeyPair();

    try {
      const encrypted = await encryptRepositorySecretKey(secretPair.secretKey, PASSPHRASE);

      expect(() =>
        createPublishSigner(
          encrypted,
          publicKeyFile(otherPair.publicKey),
          () => {
            return Promise.reject(new Error('passphrase callback must not run'));
          },
        )
      ).toThrow('Repository public key does not match secret key file');
    } finally {
      secretPair.secretKey.fill(0);
      otherPair.secretKey.fill(0);
    }
  });

  test('refuses a decrypted secret whose public bytes differ from the selected public key', async () => {
    const secretPair = createUsignKeyPair();
    const otherPair = createUsignKeyPair();

    try {
      const encrypted = await encryptRepositorySecretKey(secretPair.secretKey, PASSPHRASE);
      const actualPublic = parseUsignPublicKey(publicKeyFile(secretPair.publicKey));
      const otherPublic = parseUsignPublicKey(publicKeyFile(otherPair.publicKey));
      const mismatchedPublic = Buffer.concat([
        Buffer.from('Ed', 'ascii'),
        actualPublic.payload.subarray(2, 10),
        otherPublic.payload.subarray(10),
      ]);
      const signer = createPublishSigner(encrypted, publicKeyFile(mismatchedPublic), () => Promise.resolve(PASSPHRASE));

      await expect(signer.sign(Buffer.from('{}')))
        .rejects.toThrow('Repository public key does not match secret key file');
    } finally {
      secretPair.secretKey.fill(0);
      otherPair.secretKey.fill(0);
    }
  });
});
