import {describe, expect, it} from 'vitest';
import {validateRepositoryIndex} from '@mndw/sdk-internal';

import {PRODUCT_TARGETS, type ProductTarget} from '../go-target.js';
import {MAX_ARCHIVE_BYTES, parseArchiveFile} from './archive-read.js';
import {type RepositoryVersionEntry, buildVersionEntry, buildVersionEntryWithSources} from './entry.js';
import {ELF, sha256, zipFiles} from './test-helpers.js';

const DEFAULT_MANIFEST: Record<string, unknown> = {
  manifestVersion: 1,
  name: 'sample-widget',
  version: '1.2.3',
  type: 'widget',
  label: 'Sample',
  description: 'Sample description.',
  entry: 'index.js',
  i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
  size: {w: 4, h: 4},
};

const BACKEND_MANIFEST: Record<string, unknown> = {
  ...DEFAULT_MANIFEST,
  backend: {
    kind: 'service',
    protocolVersion: 1,
    command: 'backend/sample-widget',
    routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status'}],
  },
};

interface TextOptions {
  readonly label: string;
  readonly description?: string;
}

interface ArchiveOptions {
  readonly name?: string;
  readonly version?: string;
  readonly manifest?: Record<string, unknown>;
  readonly sdkVersion?: string;
  readonly omitLock?: boolean;
  readonly omitArtifact?: boolean;
  readonly extra?: Record<string, string | Uint8Array>;
  readonly en?: TextOptions;
  readonly ru?: TextOptions;
}

interface BackendOptions extends ArchiveOptions {
  readonly backendEntries?: Record<string, string | Uint8Array>;
  readonly artifactTarget?: ProductTarget;
  readonly artifactFiles?: readonly {readonly path: string; readonly sha256: string}[];
  readonly omitArtifactBackend?: boolean;
}

function catalog(label: string, description?: string): string {
  return JSON.stringify({
    manifest: {
      label,
      ...(description === undefined ? {} : {description}),
    },
  });
}

function lockJson(name: string, version: string, sdkVersion: string): string {
  return JSON.stringify({
    lockVersion: 1,
    plugin: {name, version},
    framework: 'svelte',
    sdkVersion,
    sharedDependencies: {},
  });
}

function frontendFiles(options: ArchiveOptions = {}): Record<string, string | Uint8Array> {
  const name = options.name ?? 'sample-widget';
  const version = options.version ?? '1.2.3';
  const manifest = options.manifest ?? {...DEFAULT_MANIFEST, name, version};
  const files: Record<string, string | Uint8Array> = {
    'manifest.json': JSON.stringify(manifest),
    'i18n/en.json': catalog(
      options.en?.label ?? 'English label',
      options.en?.description ?? 'English description',
    ),
    'i18n/ru.json': catalog(
      options.ru?.label ?? 'Русский ярлык',
      options.ru?.description ?? 'Русское описание',
    ),
    'index.js': 'export {};',
    ...options.extra,
  };

  if (options.omitLock !== true) {
    files['mndw.lock.json'] = lockJson(String(manifest.name), String(manifest.version), options.sdkVersion ?? '0.7.0');
  }

  if (options.omitArtifact !== true) {
    files['mndw-artifact.json'] = JSON.stringify({
      schemaVersion: 1,
      plugin: String(manifest.name),
      entry: String(manifest.entry),
      staticBackends: [],
    });
  }

  return files;
}

function backendFiles(target: ProductTarget, options: BackendOptions = {}): Record<string, string | Uint8Array> {
  const manifest = options.manifest ?? BACKEND_MANIFEST;
  const backendEntries = options.backendEntries ?? {'backend/sample-widget': ELF[target]};
  const artifactFiles = options.artifactFiles ?? Object.entries(backendEntries).map(([path, contents]) => {
    const bytes = typeof contents === 'string' ? Buffer.from(contents) : contents;

    return {path, sha256: sha256(bytes)};
  });
  const artifact: Record<string, unknown> = {
    schemaVersion: 1,
    plugin: String(manifest.name),
    entry: String(manifest.entry),
    staticBackends: Object.keys(backendEntries),
  };

  if (options.omitArtifactBackend !== true) {
    artifact.backend = {target: options.artifactTarget ?? target, files: artifactFiles};
  }

  const files = frontendFiles({...options, manifest, extra: {...options.extra, ...backendEntries}});

  files['mndw-artifact.json'] = JSON.stringify(artifact);

  return files;
}

function backendManifest(command: string): Record<string, unknown> {
  const backend = BACKEND_MANIFEST.backend as Record<string, unknown>;

  return {...BACKEND_MANIFEST, backend: {...backend, command}};
}

function editArtifact(
  files: Record<string, string | Uint8Array>,
  edit: (artifact: Record<string, unknown>) => void,
): void {
  const artifact = JSON.parse(String(files['mndw-artifact.json'])) as Record<string, unknown>;

  edit(artifact);

  files['mndw-artifact.json'] = JSON.stringify(artifact);
}

function archive(label: string, bytes: Uint8Array) {
  return parseArchiveFile(label, bytes);
}

function validateEntry(entry: RepositoryVersionEntry): void {
  const expectedVersion = {
    ...entry,
    publishedAt: '2026-12-22T00:00:00Z',
    sourceCommit: 'a'.repeat(40),
  };
  const result = validateRepositoryIndex({
    formatVersion: 1,
    repository: {name: 'Test repository', homepage: 'https://plugins.example.org/'},
    serial: 1,
    generatedAt: '2026-12-22T00:00:00Z',
    expiresAt: '2027-06-20T00:00:00Z',
    revokedKeys: [],
    plugins: [{
      name: String(entry.manifest.name),
      author: {id: 'a-test', name: 'Test author'},
      source: 'https://github.com/example/repo',
      license: 'MIT',
      versions: [expectedVersion],
    }],
  });

  expect(result.status).toBe('ok');

  if (result.status !== 'ok') {
    throw new Error(JSON.stringify(result));
  }

  expect(result.index.plugins[0]?.versions[0]).toEqual(expectedVersion);
}

describe('buildVersionEntry entry metadata', () => {
  it('builds an entry with manifest, mndw level, catalog texts and archive identity', () => {
    const bytes = zipFiles(backendFiles(
      'aarch64',
      {
        sdkVersion: '0.7.0',
        en: {label: 'Speed test', description: 'Measure speed.'},
        ru: {label: 'Тест скорости', description: 'Измеряет скорость.'},
      },
    ));

    expect(buildVersionEntry([archive('aarch64.zip', bytes)])).toEqual({
      version: '1.2.3',
      mndw: '0.7',
      manifest: BACKEND_MANIFEST,
      texts: {
        en: {label: 'Speed test', description: 'Measure speed.'},
        ru: {label: 'Тест скорости', description: 'Измеряет скорость.'},
      },
      archives: {
        aarch64: {
          path: 'archives/sample-widget/1.2.3/sample-widget-1.2.3-aarch64.zip',
          size: bytes.length,
          sha256: sha256(bytes),
        },
      },
    });
  });

  it('builds an entry without i18n from the manifest label and description', () => {
    const manifest = {...DEFAULT_MANIFEST};

    delete manifest.i18n;

    const entry = buildVersionEntry([archive('no-i18n.zip', zipFiles(frontendFiles({manifest})))]);

    expect(entry.texts).toEqual({
      en: {label: 'Sample', description: 'Sample description.'},
      ru: {label: 'Sample', description: 'Sample description.'},
    });
  });
});

describe('buildVersionEntry catalog texts', () => {
  it('reads flat catalog keys', () => {
    const bytes = zipFiles(frontendFiles({
      extra: {
        'i18n/en.json': JSON.stringify({'manifest.label': 'Flat English', 'manifest.description': 'Flat description.'}),
        'i18n/ru.json': JSON.stringify({'manifest.label': 'Flat Русский', 'manifest.description': 'Плоское описание.'}),
      },
    }));
    const entry = buildVersionEntry([archive('flat.zip', bytes)]);

    expect(entry.texts).toEqual({
      en: {label: 'Flat English', description: 'Flat description.'},
      ru: {label: 'Flat Русский', description: 'Плоское описание.'},
    });
  });

  it('fills a missing locale from the default locale catalog', () => {
    const manifest = {
      ...DEFAULT_MANIFEST,
      i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}},
    };
    const bytes = zipFiles(frontendFiles({
      manifest,
      en: {label: 'English label', description: 'English description.'},
    }));
    const entry = buildVersionEntry([archive('one-locale.zip', bytes)]);

    expect(entry.texts).toEqual({
      en: {label: 'English label', description: 'English description.'},
      ru: {label: 'English label', description: 'English description.'},
    });
  });

  it('falls back per field and treats empty catalog strings as missing', () => {
    const bytes = zipFiles(frontendFiles({
      extra: {
        'i18n/en.json': JSON.stringify({manifest: {label: 'English label'}}),
        'i18n/ru.json': JSON.stringify({'manifest.label': '', 'manifest.description': 'Русское описание'}),
      },
    }));
    const entry = buildVersionEntry([archive('fallback.zip', bytes)]);

    expect(entry.texts).toEqual({
      en: {label: 'English label', description: 'Sample description.'},
      ru: {label: 'English label', description: 'Русское описание'},
    });
  });
});

describe('buildVersionEntry with an icon', () => {
  const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24z"/></svg>';
  const iconManifest = {...DEFAULT_MANIFEST, icon: 'assets/icon.svg'};
  const iconArchive = (options: ArchiveOptions): Parameters<typeof buildVersionEntry>[0][number] => {
    return archive('icon.zip', zipFiles(frontendFiles({manifest: iconManifest, ...options})));
  };

  it('is refused when the archive was built for mndw 0.8, and says to raise @mndw/sdk', () => {
    const built = iconArchive({sdkVersion: '0.8.1', extra: {'assets/icon.svg': ICON_SVG}});

    expect(() => buildVersionEntry([built])).toThrow(
      /Archive icon\.zip: manifest\.json names an icon \("assets\/icon\.svg"\).*mndw 0\.8.*Raise @mndw\/sdk to 0\.9/u,
    );
  });

  it.each(['0.9.0', '1.0.0'])('is accepted when the archive was built with @mndw/sdk %s', (sdkVersion) => {
    const built = iconArchive({sdkVersion, extra: {'assets/icon.svg': ICON_SVG}});

    expect(buildVersionEntry([built]).mndw).toBe(sdkVersion === '0.9.0' ? '0.9' : '1');
  });

  it('is refused when the archive lacks the icon file', () => {
    expect(() => buildVersionEntry([iconArchive({sdkVersion: '0.9.0'})])).toThrow(
      /missing the icon file "assets\/icon\.svg".*Build the archive again/u,
    );
  });

  it('is refused when the icon file fails the check the device runs', () => {
    const script = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script/></svg>';

    expect(() => buildVersionEntry([iconArchive({sdkVersion: '0.9.0', extra: {'assets/icon.svg': script}})])).toThrow(
      /Icon "assets\/icon\.svg" \(the "icon" of manifest\.json\) has an element an icon cannot use/u,
    );
  });
});

describe('buildVersionEntry validation', () => {
  it('refuses archives with different plugin names or versions', () => {
    const first = archive('first.zip', zipFiles(frontendFiles()));

    expect(() =>
      buildVersionEntry([
        first,
        archive('other-name.zip', zipFiles(frontendFiles({name: 'other-widget'}))),
      ])
    ).toThrow(/one plugin name and version/);
    expect(() =>
      buildVersionEntry([
        first,
        archive('other-version.zip', zipFiles(frontendFiles({version: '1.2.4'}))),
      ])
    ).toThrow(/one plugin name and version/);
  });

  it('refuses a manifest that fails validation', () => {
    const bytes = zipFiles(frontendFiles({manifest: {...DEFAULT_MANIFEST, label: ''}}));

    expect(() => buildVersionEntry([archive('bad-manifest.zip', bytes)])).toThrow(/Invalid manifest/);
  });

  it('requires mndw.lock.json and a usable sdkVersion', () => {
    const missing = zipFiles(frontendFiles({omitLock: true}));
    const invalid = zipFiles(frontendFiles({sdkVersion: 'not-a-version'}));
    const newer = zipFiles(frontendFiles({sdkVersion: '1.4.2'}));

    expect(() => buildVersionEntry([archive('missing-lock.zip', missing)])).toThrow(/missing mndw\.lock\.json/);
    expect(() => buildVersionEntry([archive('bad-sdk.zip', invalid)])).toThrow(/cannot determine mndw level/);
    expect(buildVersionEntry([archive('newer.zip', newer)]).mndw).toBe('1');
  });

  it('requires mndw-artifact.json and matching artifact plugin and entry', () => {
    const missing = zipFiles(frontendFiles({omitArtifact: true}));
    const badPlugin = frontendFiles();

    editArtifact(
      badPlugin,
      (artifact) => {
        artifact.plugin = 'other-widget';
      },
    );

    const badEntry = frontendFiles();

    editArtifact(
      badEntry,
      (artifact) => {
        artifact.entry = 'other.js';
      },
    );

    expect(() => buildVersionEntry([archive('missing-artifact.zip', missing)])).toThrow(
      /missing mndw-artifact\.json/,
    );
    expect(() => buildVersionEntry([archive('bad-plugin.zip', zipFiles(badPlugin))])).toThrow(
      /plugin "other-widget" does not match manifest name/,
    );
    expect(() => buildVersionEntry([archive('bad-entry.zip', zipFiles(badEntry))])).toThrow(
      /entry "other\.js" does not match manifest entry/,
    );
  });

  it('refuses a declared catalog that is missing from the archive', () => {
    const files = frontendFiles();

    delete files['i18n/ru.json'];

    expect(() => buildVersionEntry([archive('missing-catalog.zip', zipFiles(files))])).toThrow(
      /missing catalog i18n\/ru\.json for locale ru/,
    );
  });
});

describe('buildVersionEntry repeated JSON members', () => {
  it('refuses a repeated key in an archive manifest before building its entry', () => {
    const files = frontendFiles();

    files['manifest.json'] = JSON.stringify(DEFAULT_MANIFEST).replace(
      '"name":"sample-widget"',
      '"name":"sample-widget","name":"sample-widget"',
    );

    expect(() => buildVersionEntry([archive('duplicate-manifest.zip', zipFiles(files))]))
      .toThrow('Archive duplicate-manifest.zip: manifest.json: "name" is written twice');
  });

  it('refuses repeated members in mndw-artifact.json', () => {
    const files = frontendFiles();

    files['mndw-artifact.json'] =
      '{"schemaVersion":1,"schemaVersion":1,"plugin":"sample-widget","entry":"index.js","staticBackends":[]}';

    expect(() => buildVersionEntry([archive('duplicate-artifact.zip', zipFiles(files))]))
      .toThrow('Archive duplicate-artifact.zip: mndw-artifact.json: "schemaVersion" is written twice');
  });

  it('refuses a route field with the wrong case', () => {
    const manifest = {
      ...BACKEND_MANIFEST,
      backend: {
        ...(BACKEND_MANIFEST.backend as Record<string, unknown>),
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state', Access: 'public'}],
      },
    };

    expect(() =>
      buildVersionEntry([archive(
        'wrong-case-manifest.zip',
        zipFiles(frontendFiles({manifest, extra: {'backend/sample-widget': '#!/bin/sh\nexit 0\n'}})),
      )])
    )
      .toThrow(
        'Archive wrong-case-manifest.zip: Invalid manifest for "sample-widget": backend.routes.0.Access: uses the wrong case; use "access"',
      );
  });
});

describe('buildVersionEntry artifact validation', () => {
  it('refuses an artifact backend when the manifest has no backend', () => {
    const files = frontendFiles();

    editArtifact(
      files,
      (artifact) => {
        artifact.backend = {target: 'aarch64', files: []};
      },
    );

    expect(() => buildVersionEntry([archive('no-manifest-backend.zip', zipFiles(files))])).toThrow(
      /declares a backend but manifest\.json does not/,
    );
  });

  it('refuses an artifact backend with no files', () => {
    const bytes = zipFiles(backendFiles('aarch64', {artifactFiles: []}));

    expect(() => buildVersionEntry([archive('empty-backend.zip', bytes)])).toThrow(/lists no backend files/);
  });

  it('refuses an artifact backend file missing from the archive', () => {
    const files = backendFiles('aarch64');

    delete files['backend/sample-widget'];

    expect(() => buildVersionEntry([archive('missing-backend.zip', zipFiles(files))])).toThrow(
      /lists missing backend file "backend\/sample-widget"/,
    );
  });

  it('refuses an artifact backend file whose sha256 does not match the bytes', () => {
    const files = backendFiles('aarch64');

    editArtifact(
      files,
      (artifact) => {
        const backend = artifact.backend as {files: {path: string; sha256: string}[]};
        const [file] = backend.files;

        if (file !== undefined) {
          file.sha256 = '0'.repeat(64);
        }
      },
    );

    expect(() => buildVersionEntry([archive('bad-sha.zip', zipFiles(files))])).toThrow(
      /sha256 does not match mndw-artifact\.json/,
    );
  });

  it('refuses an archive larger than 10 MiB through parseArchiveFile', () => {
    expect(() => parseArchiveFile('large.zip', new Uint8Array(MAX_ARCHIVE_BYTES + 1))).toThrow(
      /exceeds 10485760 bytes/,
    );
  });
});

describe('buildVersionEntry backend targets', () => {
  it.each(PRODUCT_TARGETS)('accepts a %s backend archive when the ELF matches mndw-artifact.json', (target) => {
    const bytes = zipFiles(backendFiles(target));
    const entry = buildVersionEntry([archive(`${target}.zip`, bytes)]);

    expect(entry.archives).toEqual({
      [target]: {
        path: `archives/sample-widget/1.2.3/sample-widget-1.2.3-${target}.zip`,
        size: bytes.length,
        sha256: sha256(bytes),
      },
    });
  });

  it('builds one entry with all three named targets and their source archives', () => {
    const inputs = new Map(PRODUCT_TARGETS.map((target) => {
      const bytes = zipFiles(backendFiles(target));

      return [target, archive(`${target}.zip`, bytes)] as const;
    }));
    const reversed = [...PRODUCT_TARGETS].reverse()
      .map((target) => inputs.get(target))
      .filter((value): value is NonNullable<typeof value> => {
        return value !== undefined;
      });
    const result = buildVersionEntryWithSources(reversed);

    expect(Object.keys(result.entry.archives)).toEqual([...PRODUCT_TARGETS]);
    expect(Object.keys(result.sources)).toEqual([...PRODUCT_TARGETS]);

    for (const target of PRODUCT_TARGETS) {
      const source = result.sources[target];
      const record = result.entry.archives[target];

      expect(source).toBe(inputs.get(target));
      expect(record?.sha256).toBe(sha256(source?.bytes ?? new Uint8Array()));
      expect(record?.size).toBe(source?.bytes.length);
    }
  });

  it('refuses a duplicate archive for the same target', () => {
    const first = archive('first.zip', zipFiles(backendFiles('aarch64'), 0));
    const second = archive('second.zip', zipFiles(backendFiles('aarch64'), 9));

    expect(() => buildVersionEntry([first, second])).toThrow(/Duplicate archive for target aarch64/);
  });
});

describe('buildVersionEntry backend commands', () => {
  it('refuses mixed any and named archives', () => {
    const manifest = backendManifest('backend/run.sh');
    const script = '#!/bin/sh\n';
    const anyArchive = archive(
      'any.zip',
      zipFiles(frontendFiles({
        manifest,
        extra: {'backend/run.sh': script},
      })),
    );
    const namedArchive = archive(
      'named.zip',
      zipFiles(backendFiles(
        'aarch64',
        {
          manifest,
          backendEntries: {'backend/run.sh': script, 'backend/helper': ELF.aarch64},
          artifactFiles: [{path: 'backend/helper', sha256: sha256(ELF.aarch64)}],
        },
      )),
    );

    expect(() => buildVersionEntry([anyArchive, namedArchive])).toThrow(/cannot mix any/);
  });

  it('accepts a script backend command without a target', () => {
    const manifest = backendManifest('backend/run.sh');
    const bytes = zipFiles(frontendFiles({manifest, extra: {'backend/run.sh': '#!/bin/sh\n'}}));
    const entry = buildVersionEntry([archive('script.zip', bytes)]);

    expect(Object.keys(entry.archives)).toEqual(['any']);
  });

  it('accepts an embedded Lua backend command without a target', () => {
    const backend = BACKEND_MANIFEST.backend as Record<string, unknown>;
    const manifest = {
      ...BACKEND_MANIFEST,
      backend: {...backend, runtime: 'embedded-lua', hostServices: {}, command: 'backend/main.lua'},
    };
    const bytes = zipFiles(frontendFiles({manifest, extra: {'backend/main.lua': 'return 1\n'}}));

    expect(Object.keys(buildVersionEntry([archive('lua.zip', bytes)]).archives)).toEqual(['any']);
  });

  it('refuses an ELF backend command without an artifact backend target', () => {
    const bytes = zipFiles(backendFiles('aarch64', {omitArtifactBackend: true}));

    expect(() => buildVersionEntry([archive('no-target.zip', bytes)])).toThrow(/build with `mndw zip --target`/);
  });

  it('checks a manifest command that is not listed in the artifact backend files', () => {
    const manifest = backendManifest('backend/run');
    const bytes = zipFiles(backendFiles(
      'aarch64',
      {
        manifest,
        backendEntries: {'backend/run': ELF.mips, 'backend/helper': ELF.aarch64},
        artifactFiles: [{path: 'backend/helper', sha256: sha256(ELF.aarch64)}],
      },
    ));

    expect(() => buildVersionEntry([archive('command-mismatch.zip', bytes)])).toThrow(
      /backend command "backend\/run" is built for mips, but the archive target is aarch64/,
    );
  });

  it('refuses a missing backend command', () => {
    const bytes = zipFiles(frontendFiles({manifest: BACKEND_MANIFEST}));

    expect(() => buildVersionEntry([archive('missing-command.zip', bytes)])).toThrow(
      /backend command "backend\/sample-widget" is missing/,
    );
  });
});

describe('buildVersionEntry backend command formats', () => {
  it.each([
    ['a Mach-O binary', new Uint8Array([0xfe, 0xed, 0xfa, 0xcf, 0, 0, 0, 0]), /macOS binary/],
    ['a PE binary', new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), /Windows binary/],
    ['an unknown binary', new TextEncoder().encode('not executable'), /not a script or ELF binary/],
  ])('refuses %s as a backend command', (_name, contents, message) => {
    const bytes = zipFiles(backendFiles(
      'aarch64',
      {
        backendEntries: {'backend/sample-widget': contents},
        omitArtifactBackend: true,
      },
    ));

    expect(() => buildVersionEntry([archive('foreign.zip', bytes)])).toThrow(message);
  });

  it('refuses a backend archive whose artifact ELF target disagrees with mndw-artifact.json', () => {
    const bytes = zipFiles(backendFiles('aarch64', {backendEntries: {'backend/sample-widget': ELF.mips}}));

    expect(() => buildVersionEntry([archive('wrong-target.zip', bytes)])).toThrow(
      /built for mips, but mndw-artifact\.json says aarch64/,
    );
  });

  it('checks every backend file listed in mndw-artifact.json', () => {
    const bytes = zipFiles(backendFiles(
      'aarch64',
      {
        backendEntries: {'backend/sample-widget': ELF.aarch64, 'backend/extra': ELF.mips},
      },
    ));

    expect(() => buildVersionEntry([archive('second-file-wrong.zip', bytes)])).toThrow(
      /backend\/extra.*built for mips, but mndw-artifact\.json says aarch64/,
    );
  });
});

describe('buildVersionEntry frontend archives', () => {
  it('folds identical unpacked frontend archives into one deterministic any archive with its source', () => {
    const files = frontendFiles();
    const first = zipFiles(files, 0);
    const second = zipFiles(files, 1);
    const third = zipFiles(files, 9);

    expect(new Set([first, second, third].map(sha256)).size).toBe(3);

    const result = buildVersionEntryWithSources([
      archive('first.zip', first),
      archive('second.zip', second),
      archive('third.zip', third),
    ]);
    const source = result.sources.any;

    expect(Object.keys(result.entry.archives)).toEqual(['any']);
    expect(source).toBeDefined();

    if (source === undefined) {
      return;
    }

    expect(result.entry.archives.any).toEqual({
      path: 'archives/sample-widget/1.2.3/sample-widget-1.2.3-any.zip',
      size: source.bytes.length,
      sha256: sha256(source.bytes),
    });

    const reversed = buildVersionEntryWithSources([
      archive('third.zip', third),
      archive('second.zip', second),
      archive('first.zip', first),
    ]);

    expect(reversed.entry).toEqual(result.entry);
    expect(JSON.stringify(reversed.entry)).toBe(JSON.stringify(result.entry));
    expect(reversed.sources.any?.bytes).toEqual(source.bytes);

    const single = buildVersionEntry([archive('single.zip', zipFiles(files))]);

    expect(Object.keys(single.archives)).toEqual(['any']);
  });

  it('chooses manifest key order independently of input order', () => {
    const reordered = Object.fromEntries(Object.entries(BACKEND_MANIFEST).reverse());
    const aarch64 = archive('a64.zip', zipFiles(backendFiles('aarch64')));
    const mips = archive('mips.zip', zipFiles(backendFiles('mips', {manifest: reordered})));
    const forward = buildVersionEntryWithSources([aarch64, mips]);
    const backward = buildVersionEntryWithSources([mips, aarch64]);

    expect(JSON.stringify(forward.entry)).toBe(JSON.stringify(backward.entry));
    expect(forward.sources.aarch64).toBe(aarch64);
    expect(forward.sources.mips).toBe(mips);
  });

  it('refuses frontend-only archives with different unpacked contents', () => {
    const first = zipFiles(frontendFiles());
    const second = zipFiles(frontendFiles({extra: {'index.js': 'export const changed = true;'}}));

    expect(() =>
      buildVersionEntry([
        archive('first.zip', first),
        archive('second.zip', second),
      ])
    ).toThrow(/identical unpacked contents/);
  });
});

describe('buildVersionEntry repository schema', () => {
  it('passes validateRepositoryIndex with the parsed version equal to a named entry', () => {
    const entry = buildVersionEntry([archive('mips.zip', zipFiles(backendFiles('mips')))]);

    validateEntry(entry);
  });

  it('passes validateRepositoryIndex with the parsed version equal to an any entry', () => {
    const entry = buildVersionEntry([archive('any.zip', zipFiles(frontendFiles()))]);

    validateEntry(entry);
  });

  it('passes validateRepositoryIndex with the parsed version equal to an entry without i18n', () => {
    const manifest = {...DEFAULT_MANIFEST};

    delete manifest.i18n;

    const entry = buildVersionEntry([archive('no-i18n.zip', zipFiles(frontendFiles({manifest})))]);

    validateEntry(entry);
  });
});
