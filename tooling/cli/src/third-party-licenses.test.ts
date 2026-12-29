import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  THIRD_PARTY_LICENSES_FILE,
  parseLinkedModules,
  renderThirdPartyLicenses,
  writeThirdPartyLicenses,
} from './third-party-licenses.js';

// Shaped like `go version -m` of mndwd: repository modules are replaced by a directory, outside ones carry a hash.
const BUILD_INFO = [
  '/out/mndwd: go1.27.4',
  '\tpath\tmndwd/cmd/mndwd',
  '\tmod\tmndwd\t(devel)\t',
  '\tdep\tterminal-page\tv0.0.0\t',
  '\t=>\t../../plugins/builtin/terminal-page/backend\t(devel)\t',
  '',
  '\tdep\tgithub.com/coder/websocket\tv1.8.15\th1:aaa',
  '\tdep\tgithub.com/Example/Forked\tv1.0.0\th1:bbb',
  '\t=>\tgithub.com/Example/Fork\tv1.0.1\th1:ccc',
  '\tdep\tmndw.local/rci\tv0.0.0\t',
  '\t=>\t../../packages/go-rci\t(devel)\t',
  '',
  // A go.work build lists workspace modules like this, without a replacement.
  '\tdep\tgithub.com/eralde/mndw/daemon/contracts-go\t(devel)\t',
  '\tbuild\t-buildmode=exe',
  '',
].join('\n');

describe('parseLinkedModules', () => {
  it('lists downloaded modules and directory replacements in code-point order, and skips the main and workspace modules', () => {
    expect(parseLinkedModules(BUILD_INFO)).toEqual({
      goVersion: 'go1.27.4',
      modules: [
        {
          path: 'github.com/Example/Fork',
          version: 'v1.0.1',
          vendorPath: 'github.com/Example/Forked',
        },
        {
          path: 'github.com/coder/websocket',
          version: 'v1.8.15',
          vendorPath: 'github.com/coder/websocket',
        },
        {
          path: 'mndw.local/rci',
          version: 'v0.0.0',
          vendorPath: 'mndw.local/rci',
          directory: '../../packages/go-rci',
        },
        {
          path: 'terminal-page',
          version: 'v0.0.0',
          vendorPath: 'terminal-page',
          directory: '../../plugins/builtin/terminal-page/backend',
        },
      ],
    });
  });
});

describe('third-party licenses', () => {
  let root: string;
  let moduleCache: string;
  let goRoot: string;

  const addModule = (directory: string, files: Record<string, string>): void => {
    mkdirSync(join(moduleCache, directory), {recursive: true});

    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(moduleCache, directory, name), text);
    }
  };

  const sources = (buildInfo: string): Parameters<typeof renderThirdPartyLicenses>[1] => ({
    cwd: root,
    buildInfo: () => buildInfo,
    goEnvironment: () => ({goRoot, moduleCache}),
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-licenses-'));
    moduleCache = join(root, 'mod');
    goRoot = join(root, 'goroot');

    mkdirSync(goRoot);
    writeFileSync(join(goRoot, 'LICENSE'), 'Go BSD license\n');
    addModule('github.com/coder/websocket@v1.8.15', {'LICENSE.txt': 'ISC license\n'});
    // The module cache stores uppercase letters of a path as `!` plus the lower-case letter.
    addModule('github.com/!example/!fork@v1.0.1', {LICENSE: 'MIT license\n', NOTICE: 'Fork notice\n'});
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  it('gives each linked outside module its name, version and full license text, plus the Go license', () => {
    const text = renderThirdPartyLicenses('/out/mndwd', sources(BUILD_INFO));

    expect(text).toContain('Go standard library (go1.27.4)\n\nGo BSD license');
    expect(text).toContain('github.com/coder/websocket v1.8.15\n\nISC license');
    expect(text).toContain('github.com/Example/Fork v1.0.1');
    expect(text).toContain('MIT license');
    expect(text).toContain('NOTICE\n\nFork notice');
    expect(text).not.toContain('terminal-page');
    expect(text).not.toContain('github.com/eralde/mndw');
  });

  it('fails when a linked module has no license file', () => {
    rmSync(join(moduleCache, 'github.com/coder/websocket@v1.8.15', 'LICENSE.txt'));

    expect(() => renderThirdPartyLicenses('/out/mndwd', sources(BUILD_INFO)))
      .toThrow(/no license file for github\.com\/coder\/websocket v1\.8\.15/u);
  });

  it('tells a module missing from the cache apart from a module without a license file', () => {
    rmSync(join(moduleCache, 'github.com/coder/websocket@v1.8.15'), {recursive: true});

    expect(() => renderThirdPartyLicenses('/out/mndwd', sources(BUILD_INFO)))
      .toThrow(/github\.com\/coder\/websocket v1\.8\.15 is not in the module cache/u);
  });

  it('reads licenses from vendor/ when vendor/modules.txt exists', () => {
    const project = join(root, 'project');
    const info = '/out/p: go1.27.4\n\tmod\tp\t(devel)\t\n\tdep\tgithub.com/coder/websocket\tv1.8.15\th1:aaa\n';

    mkdirSync(join(project, 'vendor', 'github.com', 'coder', 'websocket'), {recursive: true});
    writeFileSync(join(project, 'vendor', 'modules.txt'), '# github.com/coder/websocket v1.8.15\n');
    writeFileSync(join(project, 'vendor', 'github.com', 'coder', 'websocket', 'LICENSE'), 'Vendored ISC license\n');
    rmSync(join(moduleCache, 'github.com/coder/websocket@v1.8.15'), {recursive: true});

    expect(renderThirdPartyLicenses('/out/p', {...sources(info), cwd: project})).toContain('Vendored ISC license');

    rmSync(join(project, 'vendor', 'github.com', 'coder', 'websocket'), {recursive: true});

    expect(() => renderThirdPartyLicenses('/out/p', {...sources(info), cwd: project}))
      .toThrow(/not in the vendor directory/u);
  });

  it('includes the license of a module replaced by a local directory, and skips a local directory without one', () => {
    const project = join(root, 'project');
    const info = [
      '/out/p: go1.27.4',
      '\tmod\tp\t(devel)\t',
      '\tdep\tgithub.com/x/y\tv0.0.0\t',
      '\t=>\t./third_party/y\t(devel)\t',
      '\tdep\tmndw.local/own\tv0.0.0\t',
      '\t=>\t./own\t(devel)\t',
      '',
    ].join('\n');

    mkdirSync(join(project, 'third_party', 'y'), {recursive: true});
    mkdirSync(join(project, 'own'), {recursive: true});
    writeFileSync(join(project, 'third_party', 'y', 'LICENSE'), 'Copied MIT license\n');
    writeFileSync(join(project, 'own', 'own.go'), 'package own\n');

    const text = renderThirdPartyLicenses('/out/p', {...sources(info), cwd: project});

    expect(text).toContain('github.com/x/y (local copy)\n\nCopied MIT license');
    expect(text).not.toContain('mndw.local/own');
  });

  it('does not take source files named like a license for license text', () => {
    addModule('example.com/detect@v1.0.0', {'LICENSE-MIT': 'Detect MIT license\n', 'license.go': 'package license\n'});

    const info = '/out/p: go1.27.4\n\tmod\tp\t(devel)\t\n\tdep\texample.com/detect\tv1.0.0\th1:aaa\n';
    const text = renderThirdPartyLicenses('/out/p', sources(info));

    expect(text).toContain('Detect MIT license');
    expect(text).not.toContain('package license');

    rmSync(join(moduleCache, 'example.com/detect@v1.0.0', 'LICENSE-MIT'));

    expect(() => renderThirdPartyLicenses('/out/p', sources(info))).toThrow(
      /no license file for example\.com\/detect/u,
    );
  });

  it('falls back to the bundled Go license when the Go installation ships none', () => {
    rmSync(join(goRoot, 'LICENSE'));

    expect(renderThirdPartyLicenses('/out/mndwd', sources(BUILD_INFO))).toContain('Copyright 2009 The Go Authors.');
  });

  it('gives a binary that links no outside module the Go license alone, and writes it to the target directory', () => {
    const stdlibOnly = '/out/food: go1.27.4\n\tpath\tfood/cmd/food\n\tmod\tfood\t(devel)\t\n';
    const target = join(root, THIRD_PARTY_LICENSES_FILE);

    expect(writeThirdPartyLicenses('/out/food', root, sources(stdlibOnly))).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(
      'Third-party software linked into food\n\n'
        + 'This file is generated by the build from the Go modules the binary links, with each license text taken '
        + 'from the module. The binary links no module from outside the Go standard library.\n\n'
        + `${'='.repeat(80)}\n\nGo standard library (go1.27.4)\n\nGo BSD license\n`,
    );
  });
});
