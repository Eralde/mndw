import {spawnSync} from 'node:child_process';
import {chmodSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

import {MNDWD_PLATFORMS, type MndwdPlatform} from '../../tooling/cli/src/mndwd-platforms.js';
import {isMainModule} from '../lib/is-main-module.mjs';
import {
  type LicenseSources,
  THIRD_PARTY_LICENSES_FILE,
  writeThirdPartyLicenses,
} from '../../tooling/cli/src/third-party-licenses.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const cliPackagePath = join(repositoryRoot, 'tooling/cli/package.json');
const daemonDir = join(repositoryRoot, 'daemon/mndwd');

interface CliPackage {
  readonly license?: string;
  readonly version?: string;
  readonly homepage?: string;
  readonly repository?: {readonly url?: string};
  readonly engines?: {readonly node?: string};
}

function readCliPackage(): CliPackage {
  return JSON.parse(readFileSync(cliPackagePath, 'utf8')) as CliPackage;
}

interface CliReleaseMetadata {
  readonly license: string;
  readonly homepage: string;
  readonly repositoryUrl: string;
  readonly nodeEngine: string;
}

function cliReleaseMetadata(): CliReleaseMetadata {
  const cliPackage = readCliPackage();
  const license = cliPackage.license;

  if (typeof license !== 'string' || license.length === 0) {
    throw new Error('tooling/cli/package.json must declare a license');
  }

  const homepage = cliPackage.homepage;

  if (typeof homepage !== 'string' || homepage.length === 0) {
    throw new Error('tooling/cli/package.json must declare a homepage');
  }

  const repository = cliPackage.repository;
  const repositoryUrl = typeof repository === 'object' && repository !== null ? repository.url : undefined;

  if (typeof repositoryUrl !== 'string' || repositoryUrl.length === 0) {
    throw new Error('tooling/cli/package.json must declare repository.url');
  }

  const nodeEngine = cliPackage.engines?.node;

  if (typeof nodeEngine !== 'string' || nodeEngine.length === 0) {
    throw new Error('tooling/cli/package.json must declare engines.node');
  }

  return {license, homepage, repositoryUrl, nodeEngine};
}

export function mndwdPackageJson(platform: MndwdPlatform, version: string): Record<string, unknown> {
  const metadata = cliReleaseMetadata();
  const packageName = platform.packageName.replace('@mndw/', '');

  return {
    name: platform.packageName,
    version,
    description: platformDescription(platform),
    files: ['bin', THIRD_PARTY_LICENSES_FILE],
    bin: {mndwd: `./bin/${platform.binary}`},
    license: metadata.license,
    homepage: metadata.homepage,
    repository: {
      type: 'git',
      url: metadata.repositoryUrl,
      directory: `build/npm/mndwd/${packageName}`,
    },
    preferUnplugged: true,
    engines: {node: metadata.nodeEngine},
    // pnpm lifts these to the top level on pack. Keeping them out of the workspace manifest stops pnpm from
    // warning "Unsupported platform" about the four foreign packages on every command.
    publishConfig: {os: [platform.os], cpu: [platform.cpu]},
  };
}

function platformDescription(platform: MndwdPlatform): string {
  const os = platform.os === 'darwin' ? 'macOS' : platform.os === 'win32' ? 'Windows' : 'Linux';

  return `Prebuilt mndwd daemon binary for ${os} ${platform.cpu}.`;
}

function platformReadme(platform: MndwdPlatform): string {
  return `# ${platform.packageName}

${platformDescription(platform)}

## Part of mndw

mndw is a modular web dashboard for Keenetic/Netcraze routers. Everything in it is a plugin: a dashboard widget or a full page. See [the plugin author site](https://eralde.github.io/mndw/).

Installed automatically by \`@mndw/cli\` as an optional dependency for your platform; do not install it directly.

See [Local development](https://eralde.github.io/mndw/guides/local-development).
`;
}

export function writeMndwdPackageManifests(options: {readonly version: string; readonly packagesDir: string}): void {
  const {version, packagesDir} = options;

  for (const platform of MNDWD_PLATFORMS) {
    const packageName = platform.packageName.replace('@mndw/', '');
    const packageDir = join(packagesDir, packageName);

    mkdirSync(packageDir, {recursive: true});
    writeFileSync(
      join(packageDir, 'package.json'),
      `${JSON.stringify(mndwdPackageJson(platform, version), null, 2)}\n`,
    );
    writeFileSync(join(packageDir, 'README.md'), platformReadme(platform));
  }
}

export interface BuildMndwdPackagesOptions {
  readonly version: string;
  readonly packagesDir: string;
  readonly write?: boolean;
  /** Test seam for the `go build` call. */
  readonly spawn?: typeof spawnSync;
  /** Test seams for the notices written beside each binary. */
  readonly licenses?: LicenseSources;
}

export function buildMndwdPackages(options: BuildMndwdPackagesOptions): Promise<string[]> {
  const {version, packagesDir, write = false, spawn = spawnSync} = options;
  const outputs: string[] = [];

  if (write) {
    writeMndwdPackageManifests({version, packagesDir});
  }

  for (const platform of MNDWD_PLATFORMS) {
    const packageName = platform.packageName.replace('@mndw/', '');
    const packageDir = join(packagesDir, packageName);
    const binDir = join(packageDir, 'bin');
    const binaryPath = join(binDir, platform.binary);

    mkdirSync(binDir, {recursive: true});

    const result = spawn(
      'go',
      [
        'build',
        '-trimpath',
        '-ldflags',
        `-s -w -X main.version=${version}`,
        '-o',
        binaryPath,
        './cmd/mndwd',
      ],
      {
        cwd: daemonDir,
        env: {
          ...process.env,
          CGO_ENABLED: '0',
          GOOS: platform.goos,
          GOARCH: platform.goarch,
        },
        stdio: 'inherit',
      },
    );

    if (result.error !== undefined) {
      throw new Error(`go build failed for ${platform.packageName}: ${result.error.message}`);
    }

    if (result.signal !== null) {
      throw new Error(`go build for ${platform.packageName} terminated by signal ${result.signal}`);
    }

    if (result.status !== 0) {
      throw new Error(`go build for ${platform.packageName} exited with status ${result.status}`);
    }

    chmodSync(binaryPath, 0o755);
    // The licenses come from the binary just built, so the package names exactly the modules it links.
    writeThirdPartyLicenses(binaryPath, packageDir, {cwd: daemonDir, ...options.licenses});
    outputs.push(binaryPath);
  }

  return Promise.resolve(outputs);
}

async function main(): Promise<void> {
  const version = readCliPackage().version;

  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('tooling/cli/package.json must declare a version');
  }

  await buildMndwdPackages({version, packagesDir: join(repositoryRoot, 'build/npm/mndwd'), write: true});
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);

    process.exitCode = 1;
  });
}
