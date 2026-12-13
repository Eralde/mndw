import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import type {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

import {MNDWD_PLATFORMS} from '../../tooling/cli/src/mndwd-platforms.js';
import {buildMndwdPackages, mndwdPackageJson, writeMndwdPackageManifests} from './mndwd-packages.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const packagesDir = join(repositoryRoot, 'build/npm/mndwd');
const cliPackage = JSON.parse(readFileSync(join(repositoryRoot, 'tooling/cli/package.json'), 'utf8')) as {
  version: string;
  optionalDependencies?: Record<string, string>;
};

describe('mndwd npm packages', () => {
  it('declares release metadata and the repository directory for every platform', () => {
    for (const platform of MNDWD_PLATFORMS) {
      const packageName = platform.packageName.replace('@mndw/', '');

      expect(mndwdPackageJson(platform, cliPackage.version)).toMatchObject({
        license: 'MIT',
        homepage: 'https://eralde.github.io/mndw/',
        repository: {
          type: 'git',
          url: 'git+https://github.com/Eralde/mndw.git',
          directory: `build/npm/mndwd/${packageName}`,
        },
      });
    }
  });

  it('limits Windows x64 package to Windows x64 and ships bin and the licenses', () => {
    const platform = MNDWD_PLATFORMS.find((entry) => entry.packageName === '@mndw/mndwd-win32-x64');

    expect(platform).toBeDefined();

    if (platform === undefined) {
      return;
    }

    const packageJson = mndwdPackageJson(platform, cliPackage.version);

    expect(packageJson).toMatchObject({
      publishConfig: {os: ['win32'], cpu: ['x64']},
      files: ['bin', 'THIRD_PARTY_LICENSES'],
      bin: {mndwd: './bin/mndwd.exe'},
    });
    // pnpm warns about every workspace package with a foreign os/cpu; publishConfig applies them only when packed.
    expect(packageJson).not.toHaveProperty('os');
    expect(packageJson).not.toHaveProperty('cpu');
  });

  it('keeps committed package metadata in sync with CLI version and platform table', () => {
    for (const platform of MNDWD_PLATFORMS) {
      const packageName = platform.packageName.split('/')[1];
      const packageJson = JSON.parse(readFileSync(join(packagesDir, packageName, 'package.json'), 'utf8')) as unknown;

      expect(packageJson).toEqual(mndwdPackageJson(platform, cliPackage.version));
    }
  });

  it('generates README and matching description for every platform package', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mndw-mndwd-readmes-'));

    try {
      writeMndwdPackageManifests({version: cliPackage.version, packagesDir: directory});

      for (const platform of MNDWD_PLATFORMS) {
        const packageName = platform.packageName.split('/')[1];
        const generatedDir = join(directory, packageName);
        const metadata = JSON.parse(await readFile(join(generatedDir, 'package.json'), 'utf8')) as {
          description: string;
        };
        const readme = await readFile(join(generatedDir, 'README.md'), 'utf8');

        expect(readme.split('\n')[0]).toBe(`# ${platform.packageName}`);
        expect(readme.split('\n\n')[1]).toBe(metadata.description);
        expect(readme).toContain('https://eralde.github.io/mndw/');
        expect(readme).toContain('Installed automatically by `@mndw/cli`');
      }
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it('writes the licenses of the modules each built daemon links into its package', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mndw-mndwd-licenses-'));
    const moduleCache = join(directory, 'mod');
    const built: string[] = [];

    try {
      mkdirSync(join(moduleCache, 'example.com', 'lib@v1.0.0'), {recursive: true});
      writeFileSync(join(moduleCache, 'example.com', 'lib@v1.0.0', 'LICENSE'), 'Library license\n');

      await buildMndwdPackages({
        version: cliPackage.version,
        packagesDir: directory,
        // A stand-in for `go build`: it only creates the output file named after `-o`.
        spawn: ((_command: string, args: readonly string[]) => {
          const output = args[args.indexOf('-o') + 1] ?? '';

          writeFileSync(output, 'binary');
          built.push(output);

          return {status: 0, signal: null};
        }) as unknown as typeof spawnSync,
        licenses: {
          buildInfo: () => '/out/mndwd: go1.27.4\n\tmod\tmndwd\t(devel)\t\n\tdep\texample.com/lib\tv1.0.0\th1:abc\n',
          goEnvironment: () => ({goRoot: '/nonexistent', moduleCache}),
        },
      });

      expect(built).toHaveLength(MNDWD_PLATFORMS.length);

      for (const platform of MNDWD_PLATFORMS) {
        const notice = await readFile(
          join(directory, platform.packageName.split('/')[1] ?? '', 'THIRD_PARTY_LICENSES'),
          'utf8',
        );

        expect(notice).toContain('example.com/lib v1.0.0\n\nLibrary license');
      }
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  });

  it('declares exactly the five platform packages as workspace optional dependencies', () => {
    expect(cliPackage.optionalDependencies).toEqual(Object.fromEntries(
      MNDWD_PLATFORMS.map((platform) => [platform.packageName, 'workspace:*']),
    ));
  });
});
