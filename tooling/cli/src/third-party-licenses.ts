import {spawnSync} from 'node:child_process';
import {existsSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {basename, join, resolve} from 'node:path';

import {CliError} from './errors.js';
import {GO_LICENSE_TEXT} from './go-license.js';

/** Name of the notice file the IPK, plugin archives and npm packages carry for the Go code a binary links. */
export const THIRD_PARTY_LICENSES_FILE = 'THIRD_PARTY_LICENSES';

export interface GoEnvironment {
  readonly goRoot: string;
  readonly moduleCache: string;
}

export interface LicenseSources {
  /** Directory `go` runs in, so toolchain selection matches the build that produced the binary. */
  readonly cwd?: string;
  /** Returns the `go version -m` text of a binary. */
  readonly buildInfo?: (binaryPath: string) => string;
  /** Returns `GOROOT` and `GOMODCACHE`. */
  readonly goEnvironment?: (cwd: string | undefined) => GoEnvironment;
}

export interface LinkedModule {
  readonly path: string;
  readonly version: string;
  /** The path the module has under `vendor/`: the required path, which a replacement does not change. */
  readonly vendorPath: string;
  /** Set for a module replaced by a local directory, as written in `go.mod` (relative to the main module). */
  readonly directory?: string;
}

export interface LinkedModules {
  readonly goVersion: string;
  /**
   * Every linked module except the main module and the workspace modules of a `go.work` build, which the build info
   * lists as `(devel)` without a replacement. Modules replaced by a local directory are kept, with `directory` set.
   */
  readonly modules: readonly LinkedModule[];
}

// What a module distributes as its notice: a bare name, a `-`/`_` suffix, or a text extension, so that source files
// such as `license.go` do not match. NOTICE is included because Apache-2.0 modules require it.
const LICENSE_FILE_NAME = /^(licen[cs]e|copying|unlicense|notice)([-_][^.]*)?(\.(md|markdown|txt|rst))?$/iu;

const SEPARATOR = '='.repeat(80);

function defaultBuildInfo(cwd: string | undefined): (binaryPath: string) => string {
  return (binaryPath) => {
    const result = spawnSync('go', ['version', '-m', binaryPath], {cwd, encoding: 'utf8'});

    if (result.error) {
      throw new CliError(`go version -m ${binaryPath} could not start: ${result.error.message}`);
    }

    if (result.status !== 0) {
      throw new CliError(`go version -m ${binaryPath} failed: ${result.stderr.trim()}`);
    }

    return result.stdout;
  };
}

function defaultGoEnvironment(cwd: string | undefined): GoEnvironment {
  const result = spawnSync('go', ['env', 'GOROOT', 'GOMODCACHE'], {cwd, encoding: 'utf8'});

  if (result.error) {
    throw new CliError(`go env could not start: ${result.error.message}`);
  }

  if (result.status !== 0) {
    throw new CliError(`go env failed: ${result.stderr.trim()}`);
  }

  const [goRoot, moduleCache] = result.stdout.split('\n').map((line) => line.trim());

  if (!goRoot || !moduleCache) {
    throw new CliError('go env did not report GOROOT and GOMODCACHE');
  }

  return {goRoot, moduleCache};
}

/** A module version `go version -m` prints for code that is not a downloaded module: a directory or the main module. */
function isDevelVersion(version: string): boolean {
  return version === '' || version === '(devel)';
}

function isLocalReplacement(path: string, version: string): boolean {
  return isDevelVersion(version) || path.startsWith('.') || path.startsWith('/');
}

// Code-point order, not `localeCompare`: the order is part of the file, which must not vary with the build host's locale.
function compareByPath(a: LinkedModule, b: LinkedModule): number {
  if (a.path === b.path) {
    return 0;
  }

  return a.path < b.path ? -1 : 1;
}

/**
 * Reads the modules a Go binary links from its `go version -m` text. Unlike `go list -m all`, the build info names
 * only modules that contribute packages to the binary.
 */
export function parseLinkedModules(buildInfo: string): LinkedModules {
  const lines = buildInfo.split(/\r?\n/u);
  const goVersion = /:\s+(go\S+)\s*$/u.exec(lines[0] ?? '')?.[1];

  if (goVersion === undefined) {
    throw new CliError(`not a Go build info: ${JSON.stringify(lines[0] ?? '')}`);
  }

  const modules: LinkedModule[] = [];
  let pending: LinkedModule | undefined;

  const flush = (): void => {
    if (pending !== undefined) {
      modules.push(pending);

      pending = undefined;
    }
  };

  for (const line of lines.slice(1)) {
    const [kind, path = '', version = ''] = line.replace(/^\t/u, '').split('\t');

    if (kind === 'dep') {
      flush();

      pending = isDevelVersion(version) ? undefined : {path, version, vendorPath: path};
    } else if (kind === '=>' && pending !== undefined) {
      pending = isLocalReplacement(path, version)
        ? {...pending, directory: path}
        : {path, version, vendorPath: pending.vendorPath};
    } else if (kind !== '' && kind !== undefined) {
      flush();
    }
  }

  flush();

  return {goVersion, modules: modules.sort(compareByPath)};
}

// The module cache lower-cases uppercase letters as `!x` so case-insensitive file systems keep paths apart.
function escapeCachePath(value: string): string {
  return value.replace(/[A-Z]/gu, (letter) => `!${letter.toLowerCase()}`);
}

function readLicenseText(file: string): string {
  const text = readFileSync(file, 'utf8');

  return text.replaceAll('\r\n', '\n').trim();
}

function readLicenseFiles(directory: string): {name: string; text: string}[] {
  if (!existsSync(directory)) {
    return [];
  }

  return readdirSync(directory)
    .filter((name) => LICENSE_FILE_NAME.test(name) && statSync(join(directory, name)).isFile())
    .sort()
    .map((name) => ({name, text: readLicenseText(join(directory, name))}))
    .filter((file) => file.text.length > 0);
}

function readGoLicense(goRoot: string): string {
  const file = join(goRoot, 'LICENSE');

  return existsSync(file) ? readLicenseText(file) : GO_LICENSE_TEXT;
}

interface ModuleLicenses {
  readonly files: {name: string; text: string}[];
  /** Where they were read, for the error text. */
  readonly directory: string;
}

/**
 * Finds the license files of a linked module: in its replacement directory, in `vendor/` of a vendored build, or in
 * the module cache. Returns `null` for a locally replaced module without any: repository packages carry no license
 * of their own, so they stay out of the notice.
 */
function findModuleLicenses(module: LinkedModule, cwd: string, moduleCache: string): ModuleLicenses | null {
  if (module.directory !== undefined) {
    const directory = resolve(cwd, module.directory);
    const files = readLicenseFiles(directory);

    return files.length === 0 ? null : {files, directory};
  }

  const vendored = existsSync(join(cwd, 'vendor', 'modules.txt'));
  const directory = vendored
    ? join(cwd, 'vendor', module.vendorPath)
    : join(moduleCache, `${escapeCachePath(module.path)}@${escapeCachePath(module.version)}`);

  if (!existsSync(directory)) {
    const where = vendored
      ? 'the vendor directory (run `go mod vendor`)'
      : 'the module cache (vendored build or cleaned cache?)';

    throw new CliError(`module ${module.path} ${module.version} is not in ${where}: ${directory} does not exist`);
  }

  const files = readLicenseFiles(directory);

  if (files.length === 0) {
    throw new CliError(
      `no license file for ${module.path} ${module.version}: found no LICENSE, COPYING or NOTICE file in ${directory}`,
    );
  }

  return {files, directory};
}

/**
 * Builds the notice text of a compiled Go binary: the Go license, which covers the standard library linked into every
 * Go binary, and then each outside module it links with its name, version and full license text from the module
 * cache (or `vendor/`). A linked module without a license file fails the build.
 */
export function renderThirdPartyLicenses(binaryPath: string, sources: LicenseSources = {}): string {
  const {goVersion, modules} = parseLinkedModules(
    (sources.buildInfo ?? defaultBuildInfo(sources.cwd))(binaryPath),
  );
  const {goRoot, moduleCache} = (sources.goEnvironment ?? defaultGoEnvironment)(sources.cwd);
  const sections: string[] = [];

  for (const module of modules) {
    const licenses = findModuleLicenses(module, sources.cwd ?? process.cwd(), moduleCache);

    if (licenses === null) {
      continue;
    }

    const {files} = licenses;
    const body = files.map((file) => files.length === 1 ? file.text : `${file.name}\n\n${file.text}`).join('\n\n');
    const heading = module.directory === undefined ? `${module.path} ${module.version}` : `${module.path} (local copy)`;

    sections.push(`${heading}\n\n${body}`);
  }

  const header = `Third-party software linked into ${basename(binaryPath)}\n\n`
    + 'This file is generated by the build from the Go modules the binary links, '
    + 'with each license text taken from the module.'
    + (sections.length === 0 ? ' The binary links no module from outside the Go standard library.' : '');

  return `${
    [header, `Go standard library (${goVersion})\n\n${readGoLicense(goRoot)}`, ...sections].join(`\n\n${SEPARATOR}\n\n`)
  }\n`;
}

/** Writes `THIRD_PARTY_LICENSES` for `binaryPath` into `destinationDir` and returns its path. */
export function writeThirdPartyLicenses(
  binaryPath: string,
  destinationDir: string,
  sources: LicenseSources = {},
): string {
  const target = join(destinationDir, THIRD_PARTY_LICENSES_FILE);

  writeFileSync(target, renderThirdPartyLicenses(binaryPath, sources));

  return target;
}
