import {spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

import {auditPx} from './audit-px.mjs';

const temporaryDirectories: string[] = [];

const makeFixture = async (contents: string, relativePath = 'fixture.css'): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mndw-px-audit-'));

  temporaryDirectories.push(root);

  const file = join(root, relativePath);

  await mkdir(join(file, '..'), {recursive: true});
  await writeFile(file, contents, 'utf8');

  return root;
};

// Node resolves module URLs through symlinks (macOS `/var` -> `/private/var`), so spawn the real checkout path.
const makeScriptCheckout = async (): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), 'mndw audit #проверка-'));
  const root = await realpath(directory);

  temporaryDirectories.push(root);

  await mkdir(join(root, 'build/scripts'), {recursive: true});
  await mkdir(join(root, 'build/lib'), {recursive: true});

  await Promise.all([
    ...['audit-px.mjs', 'audit-type.mjs'].map((name) =>
      copyFile(new URL(`./${name}`, import.meta.url), join(root, 'build/scripts', name))
    ),
    copyFile(new URL('../lib/is-main-module.mjs', import.meta.url), join(root, 'build/lib/is-main-module.mjs')),
  ]);

  return root;
};

afterEach(async () => {
  const {rm} = await import('node:fs/promises');

  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, {recursive: true, force: true})));
});

describe('auditPx', () => {
  it.each([
    ['padding: 8px', false],
    ['outline-offset: 3px', true],
    ['outline-offset: -3px', true],
    ['padding: 3px', false],
    ['border: 1px solid red', true],
    ['box-shadow: 0 8px 24px black', true],
    ['filter: drop-shadow(0 0 4px red)', true],
    ['@media (max-width: 720px)', true],
    ['@container card (max-width: 420px)', true],
    ['width: min(80vw, 280px)', true],
    ['width: calc(var(--size) - 8px)', false],
    ['margin-block-end: calc(0.75rem - var(--mndw-scrollbar-gutter, 0px))', true],
    ['padding: var(--gap, 0px)', true],
    ['padding: var(--gap, 4px)', false],
    ['padding: var(--gap, 0px 4px)', false],
    ['padding: calc(var(--gap, 0px) + 0px)', false],
    ['padding-block: max(0px, calc(1rem - 2rem))', true],
    ['width: min(0.0px, 2rem)', true],
    ['width: clamp(0px, 1rem, 2rem)', true],
    ['width: max(2px, 2rem)', false],
    ['--mndw-target-min: 0px', true],
    ['--mndw-target-min: 0px 2px', false],
    ['targetMin: \'0px\',', true],
    ['margin: 0px', false],
    ['style.padding = `${padding}px`', false],
  ])('classifies %s as %s', async (source, allowed) => {
    const root = await makeFixture(source);
    const result = auditPx({roots: [root]});

    expect(result.violations.length === 0).toBe(allowed);
  });

  it('strips comments without treating comment markers inside strings as comments', async () => {
    const root = await makeFixture(
      `
      /* padding: 8px */
      // margin: 4px
      <!-- width: 2px -->
      const value = "// keep 3px";
      const css = 'padding: 6px';
    `,
      'fixture.ts',
    );

    const result = auditPx({roots: [root]});

    expect(result.violations).toHaveLength(2);
    expect(result.violations.map(({line}) => line)).toEqual([5, 6]);
  });

  it('matches digit-bearing custom properties and ignores identifier text', async () => {
    const root = await makeFixture(`
      :root { --mndw-space-1: 4px; --shadow1: 1px; }
      const identifier = 'udpxy';
    `);

    const result = auditPx({roots: [root]});

    expect(result.violations).toHaveLength(2);
  });

  it('allows known runtime geometry forms only at their allowlisted paths', async () => {
    const root = await makeFixture(
      'const style = `left: ${anchor.left}px; top: ${anchor.top}px;`',
      'frontend/ui/src/charts/chart-frame.ts',
    );
    const result = auditPx({roots: [root]});

    expect(result.violations).toEqual([]);

    const unexpectedRoot = await makeFixture('const style = `${value}px`;', 'frontend/ui/src/charts/chart-frame.ts');
    const unexpected = auditPx({roots: [unexpectedRoot]});

    expect(unexpected.violations).toHaveLength(1);
  });

  it('allows the bar core\'s own px formatter and sticky probe, and nothing else in those files', async () => {
    const formatter = await makeFixture(
      'const px = (value: number): string => `${Math.round(value * 100) / 100}px`;',
      'frontend/ui/src/scroll-area/scrollbar-core.ts',
    );
    const probe = await makeFixture(
      'frame.style.cssText = `inline-size: ${PROBE_SIZE_PX}px; padding: ${PROBE_PADDING_PX}px;`;',
      'frontend/ui/src/scroll-area/sticky-base.ts',
    );
    const stray = await makeFixture('const label = `${value}px`;', 'frontend/ui/src/scroll-area/scrollbar-core.ts');
    const strayProbe = await makeFixture(
      'const label = `${PROBE_SIZE_PX}px ${value}px`;',
      'frontend/ui/src/scroll-area/sticky-base.ts',
    );
    const strayElsewhere = await makeFixture(
      'const px = (value: number): string => `${Math.round(value * 100) / 100}px`;',
      'frontend/ui/src/scroll-area/scroll-area.ts',
    );

    expect(auditPx({roots: [formatter]}).violations).toEqual([]);
    expect(auditPx({roots: [probe]}).violations).toEqual([]);
    expect(auditPx({roots: [stray]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayProbe]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayElsewhere]}).violations).toHaveLength(1);
  });

  it('allows the dashboard resize bottom room padding only in its own file and property', async () => {
    const room = await makeFixture(
      'scroller.style.paddingBottom = `${room.basePaddingBottom + room.extraPaddingBottom}px`;',
      'frontend/host/src/dashboard/resize-edge-scroll.ts',
    );
    const strayProperty = await makeFixture(
      'scroller.style.paddingTop = `${room.extraPaddingBottom}px`;',
      'frontend/host/src/dashboard/resize-edge-scroll.ts',
    );
    const strayFile = await makeFixture(
      'scroller.style.paddingBottom = `${room.extraPaddingBottom}px`;',
      'frontend/host/src/dashboard/other.ts',
    );

    expect(auditPx({roots: [room]}).violations).toEqual([]);
    expect(auditPx({roots: [strayProperty]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayFile]}).violations).toHaveLength(1);
  });

  it('allows the reorder layer\'s measured widths (template values, not literals) only in its own file and property', async () => {
    const preview = await makeFixture(
      'this.preview.style.width ||= `${sourceRect.width}px`;',
      'frontend/ui/src/reorder/drag-layer.ts',
    );
    const line = await makeFixture(
      'this.line.style.width = `${right - left}px`;',
      'frontend/ui/src/reorder/drag-layer.ts',
    );
    const strayProperty = await makeFixture(
      'this.line.style.paddingTop = `${right - left}px`;',
      'frontend/ui/src/reorder/drag-layer.ts',
    );
    const strayFile = await makeFixture(
      'this.line.style.width = `${right - left}px`;',
      'frontend/ui/src/reorder/other.ts',
    );
    const literal = await makeFixture(
      'this.line.style.width = \'240px\';',
      'frontend/ui/src/reorder/drag-layer.ts',
    );

    expect(auditPx({roots: [preview]}).violations).toEqual([]);
    expect(auditPx({roots: [line]}).violations).toEqual([]);
    expect(auditPx({roots: [literal]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayProperty]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayFile]}).violations).toHaveLength(1);
  });

  it('allows the reorder test helper\'s row gap (a number argument) only in its own file and property', async () => {
    const gap = await makeFixture('list.style.rowGap = `${gap}px`;', 'frontend/ui/src/testing/reorder.ts');
    const strayValue = await makeFixture('list.style.rowGap = `${other}px`;', 'frontend/ui/src/testing/reorder.ts');
    const strayProperty = await makeFixture('list.style.width = `${gap}px`;', 'frontend/ui/src/testing/reorder.ts');
    const strayFile = await makeFixture('list.style.rowGap = `${gap}px`;', 'frontend/ui/src/testing/other.ts');

    expect(auditPx({roots: [gap]}).violations).toEqual([]);
    expect(auditPx({roots: [strayValue]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayProperty]}).violations).toHaveLength(1);
    expect(auditPx({roots: [strayFile]}).violations).toHaveLength(1);
  });

  it('allows breakpoint concatenation', async () => {
    const breakpointRoot = await makeFixture(
      'const query = \'(max-width: \' + MOBILE_BREAKPOINT_PX + \'px)\';',
      'frontend/host/src/layout/breakpoint.ts',
    );

    expect(auditPx({roots: [breakpointRoot]}).violations).toEqual([]);
  });

  it.each([
    ['position: absolute; width: 1px; height: 1px; margin: -1px; clip: rect(0, 0, 0, 0);', true],
    ['position: absolute; inline-size: 1px; block-size: 1px; clip-path: inset(50%);', true],
    ['.a { clip: rect(0, 0, 0, 0); position: absolute; }\n.b { width: 1px; }', false],
    ['.a { position: absolute; width: 1px; }', false],
    ['.a { clip-path: inset(50%); width: 1px; }', false],
    ['.a { position: absolute; clip: rect(0, 0, 0, 0); width: 2px; }', false],
  ])('treats a clipped 1px box as visually hidden: %s -> %s', async (rule, allowed) => {
    const source = rule.startsWith('.') ? rule : `.sr-only { ${rule} }`;
    const root = await makeFixture(source);

    expect(auditPx({roots: [root]}).violations.length === 0).toBe(allowed);
  });

  it.each([
    ['node.style.left = `${left}px`;', true],
    ['node.style.transform = `translateX(${dx}px)`;', true],
    ['const value = `translateY(${offset}px)`;', true],
    ['node.style.width = `${width}px`;', false],
    ['node.style.leftover = `${width}px`;', false],
    ['const value = `${offset}px`;', false],
  ])('allows runtime geometry templates by what they feed: %s -> %s', async (source, allowed) => {
    const root = await makeFixture(source, 'fixture.ts');

    expect(auditPx({roots: [root]}).violations.length === 0).toBe(allowed);
  });

  it('allows a px inside an at-rule header even after an earlier closed at-rule block', async () => {
    const closedBlock = '@media (max-width: 720px) { .a { color: red; } }\n';
    const root = await makeFixture(`${closedBlock}@container card (max-width: 359px) { .b { color: red; } }`);
    const bodyRoot = await makeFixture(`${closedBlock}@container card (max-width: 359px) { .b { padding: 8px; } }`);

    expect(auditPx({roots: [root]}).violations).toEqual([]);
    expect(auditPx({roots: [bodyRoot]}).violations).toHaveLength(1);
  });

  it('skips any node_modules directory but not a file merely named node_modules', async () => {
    const root = await makeFixture('padding: 8px', 'plugins/a/node_modules/.vite/deps/chunk.js');
    const namedRoot = await makeFixture('padding: 8px', 'node_modules.ts');

    expect(auditPx({roots: [root]}).violations).toEqual([]);
    expect(auditPx({roots: [namedRoot]}).violations).toHaveLength(1);
  });

  it('allows the built-in plugin exceptions only on their own lines in their own files', async () => {
    const path = 'plugins/builtin/ports-widget/src/components/PortColumn.svelte';
    const root = await makeFixture('.a {\n  padding: 2px;\n  top: 3px;\n}', path);
    const otherLine = await makeFixture('.a {\n  padding: 3px;\n}', path);
    const otherFile = await makeFixture('.a {\n  padding: 2px;\n}', 'plugins/builtin/ports-widget/src/Other.svelte');

    expect(auditPx({roots: [root]}).violations).toEqual([]);
    expect(auditPx({roots: [otherLine]}).violations).toHaveLength(1);
    expect(auditPx({roots: [otherFile]}).violations).toHaveLength(1);
  });

  it('excludes test files and end-to-end fixtures', async () => {
    const root = await makeFixture('padding: 8px', 'component.test.ts');
    const fixtureRoot = await makeFixture('padding: 8px', 'frontend/ui/e2e/fixtures/component.ts');

    expect(auditPx({roots: [root]}).violations).toEqual([]);
    expect(auditPx({roots: [fixtureRoot]}).violations).toEqual([]);
  });

  it('runs from a checkout path with a space, #, and non-ASCII letters', async () => {
    const root = await makeScriptCheckout();

    await writeFile(join(root, 'fixture.css'), 'padding: 12px;\n', 'utf8');

    const result = spawnSync(
      process.execPath,
      [join(root, 'build/scripts/audit-px.mjs'), root],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('fixture.css:1:');
  });
});
