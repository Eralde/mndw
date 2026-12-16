import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {createBackendWatchPolicy} from './watch-policy.js';

describe('Go backend watch policy', () => {
  it('accepts Go sources and module files while filtering generated files and caches', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-watch-policy-'));
    const backendDir = join(root, 'backend');

    mkdirSync(join(backendDir, 'cmd', 'service'), {recursive: true});

    try {
      const policy = createBackendWatchPolicy({
        backendDir,
        commands: [join(backendDir, 'service')],
      });
      const cases = [
        ['helper.go', true],
        ['go.mod', true],
        ['go.sum', false],
        ['README.md', false],
        ['templates/page.html', true],
        ['.cache/module/cache.bin', false],
        ['.gocache/build/cache.bin', false],
        ['cmd/service/main.go', true],
        ['service', false],
      ] as const;

      for (const [path, expected] of cases) {
        expect(policy.accepts(join(backendDir, path)), path).toBe(expected);
      }
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('backend build-hook watch policy', () => {
  it('ignores only named hook output and keeps handwritten Lua and script commands', () => {
    const backendDir = '/plugin/backend';
    const lua = createBackendWatchPolicy({
      backendDir,
      commands: [join(backendDir, 'main.lua')],
      runtime: 'embedded-lua',
      backendBinaryName: 'lua-bundle',
    });
    const go = createBackendWatchPolicy({
      backendDir,
      commands: [join(backendDir, 'compiled-server'), join(backendDir, 'extra.sh')],
      backendBinaryName: 'compiled-server',
    });

    expect(lua.accepts(join(backendDir, 'main.lua'))).toBe(true);
    expect(go.accepts(join(backendDir, 'extra.sh'))).toBe(true);
    expect(go.accepts(join(backendDir, 'compiled-server'))).toBe(false);
  });
});

describe('native backend watch policy', () => {
  it('accepts native source extensions and filters unsupported files and command outputs', () => {
    const backendDir = '/plugin/backend';
    const policy = createBackendWatchPolicy({
      backendDir,
      commands: [join(backendDir, 'service')],
      language: 'nim',
    });
    const cases = [
      ['main.nim', true],
      ['config.nims', true],
      ['nim.cfg', true],
      ['main.c', true],
      ['main.cpp', true],
      ['main.h', true],
      ['main.hh', true],
      ['main.hxx', true],
      ['main.hpp', true],
      ['main.inl', true],
      ['main.ipp', true],
      ['main.cc', false],
      ['src/README.md', false],
      ['service', false],
    ] as const;

    for (const [path, expected] of cases) {
      expect(policy.accepts(join(backendDir, path)), path).toBe(expected);
    }
  });
});
