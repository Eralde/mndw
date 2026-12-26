import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {SHARED_DEPENDENCIES} from '@mndw/sdk-internal/shared-dependencies';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {packageNameOf, verifySharedVersions} from './shared-versions.js';

let projectDir: string;

const writePackage = (name: string, version: string, subpaths: readonly string[]): void => {
  const root = join(projectDir, 'node_modules', name);
  const exportsMap: Record<string, string> = {'.': './index.js'};

  mkdirSync(root, {recursive: true});
  writeFileSync(join(root, 'index.js'), 'export default 1;\n');

  for (const subpath of subpaths) {
    mkdirSync(join(root, subpath), {recursive: true});
    writeFileSync(join(root, subpath, 'index.js'), 'export default 2;\n');
    // A nested manifest below the package root (named `<pkg>/<sub>`, as rxjs ships them) must not be
    // mistaken for the package manifest.
    writeFileSync(
      join(root, subpath, 'package.json'),
      JSON.stringify({name: `${name}/${subpath}`, version: '0.0.0', type: 'module'}),
    );

    exportsMap[`./${subpath}`] = `./${subpath}/index.js`;
  }

  writeFileSync(join(root, 'package.json'), JSON.stringify({name, version, exports: exportsMap}));
};

beforeAll(() => {
  projectDir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'mndw-shared-versions-'));

  writePackage('fake-lib', '1.2.3', ['sub']);
  writePackage('@fake/scoped', '2.0.0', ['extra']);
});

afterAll(() => {
  rmSync(projectDir, {recursive: true, force: true});
});

describe('verifySharedVersions', () => {
  it('passes when every declared version equals the resolved package version', async () => {
    await expect(verifySharedVersions(
      [
        {bundle: 'fake-lib', version: '1.2.3', specifiers: ['fake-lib'], entryPoint: 'fake-lib'},
        {bundle: 'fake-lib-sub', version: '1.2.3', specifiers: ['fake-lib/sub'], entryPoint: 'fake-lib/sub'},
        {bundle: 'scoped', version: '2.0.0', specifiers: ['@fake/scoped', '@fake/scoped/extra']},
      ],
      projectDir,
    )).resolves.toBeUndefined();
  });

  it('names the package, the declared version and the resolved version on a mismatch', async () => {
    await expect(verifySharedVersions(
      [
        {bundle: 'fake-lib', version: '1.2.2', specifiers: ['fake-lib'], entryPoint: 'fake-lib'},
      ],
      projectDir,
    )).rejects.toThrow(/fake-lib .*declared 1\.2\.2, resolved 1\.2\.3/);
  });

  it('checks an entry that only exposes a subpath', async () => {
    await expect(verifySharedVersions(
      [
        {bundle: 'fake-lib-sub', version: '9.9.9', specifiers: ['fake-lib/sub'], entryPoint: 'fake-lib/sub'},
      ],
      projectDir,
    )).rejects.toThrow(
      /fake-lib \(fake-lib\/sub, bundle fake-lib-sub\): declared 9\.9\.9, resolved 1\.2\.3/,
    );
  });

  it('checks every package behind a co-bundled entry and reports all mismatches', async () => {
    const failure = await verifySharedVersions(
      [
        {bundle: 'co-bundle', version: '1.2.3', specifiers: ['fake-lib', '@fake/scoped/extra']},
        {bundle: 'stale', version: '0.0.1', specifiers: ['fake-lib/sub']},
      ],
      projectDir,
    ).then(() => '', (error: Error) => error.message);

    expect(failure).toContain('@fake/scoped (@fake/scoped/extra, bundle co-bundle): declared 1.2.3, resolved 2.0.0');
    expect(failure).toContain('fake-lib (fake-lib/sub, bundle stale): declared 0.0.1, resolved 1.2.3');
    expect(failure).not.toContain('bundle co-bundle): declared 1.2.3, resolved 1.2.3');
  });

  it('checks the entry point even when it is not a public specifier', async () => {
    await expect(verifySharedVersions(
      [
        {bundle: 'internal', version: '2.0.0', specifiers: ['@fake/scoped'], entryPoint: 'fake-lib'},
      ],
      projectDir,
    )).rejects.toThrow(/fake-lib .*declared 2\.0\.0, resolved 1\.2\.3/);
  });

  it('fails when a specifier does not resolve', async () => {
    await expect(verifySharedVersions(
      [
        {bundle: 'missing', version: '1.0.0', specifiers: ['not-installed']},
      ],
      projectDir,
    )).rejects.toThrow(/not-installed/);
  });

  it('fails with the specifier and file when the resolved file belongs to a differently named package', async () => {
    const root = join(projectDir, 'node_modules', 'alias-lib');

    mkdirSync(root, {recursive: true});
    writeFileSync(join(root, 'index.js'), 'export default 3;\n');
    writeFileSync(join(root, 'package.json'), JSON.stringify({name: 'other-name', version: '1.0.0', main: 'index.js'}));

    await expect(verifySharedVersions(
      [
        {bundle: 'alias', version: '1.0.0', specifiers: ['alias-lib']},
      ],
      projectDir,
    )).rejects.toThrow(/No package\.json named alias-lib above .*alias-lib\/index\.js/);
  });

  it('matches the packages the host actually resolves', async () => {
    await verifySharedVersions(SHARED_DEPENDENCIES, join(import.meta.dirname, '..'));
  });
});

describe('packageNameOf', () => {
  it.each([
    ['rxjs', 'rxjs'],
    ['rxjs/operators', 'rxjs'],
    ['@angular/core', '@angular/core'],
    ['@angular/core/rxjs-interop', '@angular/core'],
  ])('maps %s to %s', (specifier, expected) => {
    expect(packageNameOf(specifier)).toBe(expected);
  });
});
