import {spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, realpath, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

import {EXCEPTION_KINDS, ROLES, auditType} from './audit-type.mjs';

const ADAPTIVE_STYLE =
  'font-size: clamp(var(--mndw-type-body-size), 9cqmin, var(--mndw-type-metric-size)); line-height: 1.15';

const temporaryDirectories: string[] = [];

const makeFixture = async (contents: string, relativePath = 'fixture.css'): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mndw-type-audit-'));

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

const violationLines = async (contents: string, relativePath = 'fixture.css'): Promise<number[]> => {
  const root = await makeFixture(contents, relativePath);

  return auditType({roots: [root]}).violations.map(({line}) => line);
};

afterEach(async () => {
  const {rm} = await import('node:fs/promises');

  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, {recursive: true, force: true})));
});

describe('auditType declarations', () => {
  it.each([
    ['font: var(--mndw-type-body)', true],
    ['font: inherit', true],
    ['font: var(--mndw-type-large)', false],
    ['font: 600 1rem/1.5 sans-serif', false],
    ['font-size: inherit', true],
    ['font-size: 0', true],
    ['font-size: var(--mndw-type-body-size)', false],
    ['font-size: var(--mndw-text-sm)', false],
    ['font-size: 1.125rem; /* type-exception: icon */', true],
    ['font-weight: var(--mndw-weight-semibold)', true],
    ['font-weight: normal', true],
    ['font-weight: 700', false],
    ['font-weight: var(--mndw-type-metric-weight)', false],
    ['line-height: inherit', true],
    ['line-height: 0', true],
    ['line-height: 1.4', false],
    ['min-height: calc(2 * var(--mndw-type-body-line-height))', true],
    ['--local-font-size: 1rem', true],
    ['color: var(--mndw-text-muted)', true],
    ['padding: var(--mndw-leading)', false],
  ])('classifies %s as allowed=%s', async (source, allowed) => {
    expect((await violationLines(source)).length === 0).toBe(allowed);
  });

  it.each([
    ['<text font-size="12">x</text>', false, 'fixture.svelte'],
    ['<div style:font-size="12px"></div>', false, 'fixture.svelte'],
    ['<div style:font-size={size}></div>', false, 'fixture.svelte'],
    ['<div style="font-size: var(--mndw-text-xs)"></div>', false, 'fixture.svelte'],
    ['<div style="font: var(--mndw-type-caption)"></div>', true, 'fixture.svelte'],
    ['<text :font-size="size">x</text>', false, 'fixture.vue'],
    ['<text :style="{\'font-size\': \'12px\'}">x</text>', false, 'fixture.vue'],
    ['<text [attr.font-size]="12">x</text>', false, 'fixture.html'],
    ['<span [style.font-size.px]="12"></span>', false, 'fixture.html'],
    ['<span [style.font-size]="\'inherit\'"></span>', true, 'fixture.html'],
  ])('applies the CSS rules to markup: %s (allowed=%s)', async (source, allowed, file) => {
    expect((await violationLines(source, file)).length === 0).toBe(allowed);
  });

  it('knows exactly the seven roles', () => {
    expect([...ROLES]).toEqual(['heading-1', 'heading-2', 'heading-3', 'body', 'caption', 'micro', 'metric']);
  });

  it('ignores declarations in comments', async () => {
    expect(await violationLines('/* font-size: 12px */\n// font-weight: 700\n<!-- line-height: 2 -->')).toEqual([]);
  });
});

describe('auditType declarations in script code', () => {
  it.each([
    ['el.style.fontSize = \'12px\';', false],
    ['el.style.fontSize = \'inherit\';', true],
    ['const style = {fontWeight: 700};', false],
    ['d3.select(el).attr(\'font-size\', 9);', false],
    ['text.setAttribute(\'font-size\', \'12\');', false],
    ['const px = getComputedStyle(document.documentElement).fontSize;', true],
    ['const html = `<i style="font-size: 12px"></i>`;', false],
    ['const css = css`:host {font-size: var(--mndw-text-sm);}`;', false],
    ['const styles = styleMap({\'font-size\': \'12px\'});', false],
    ['const css = css`:host {font: var(--mndw-type-${role})}`;', true],
    ['const css = css`:host {font-size: var(--mndw-type-${role}-size)}`;', false],
    ['const css = css`:host {line-height: var(--mndw-type-${role}-line-height)}`;', false],
    ['interface Options {fontSize: number; lineHeight: string}', true],
    ['type Metrics = {fontWeight: number | undefined; font: string | null};', true],
    ['const {fontSize: size, lineHeight: lh} = getComputedStyle(el);', true],
    ['const {a: {fontSize: size}} = getComputedStyle(el);', false],
    ['const {style = {fontSize: 9}} = props;', false],
    ['const style = {fontSize: size};', false],
    ['const topInset = (base: number, lineHeight: number): number => Math.max(base, lineHeight);', true],
    ['class A { private f(lineHeight: number): void {} }', true],
    ['const g = (lineHeight: number = 20): number => lineHeight;', true],
    ['type Measure = (fontSize: number | undefined) => void;', true],
    ['const style = {fontSize: calc(1rem + 2px)};', false],
    ['const style = {fontSize: number == 1 ? 12 : 14};', false],
    ['const style = {fontWeight: \'var(--mndw-weight-semibold)\'};', true],
  ])('applies the CSS rules to script code: %s (allowed=%s)', async (source, allowed) => {
    expect((await violationLines(source, 'fixture.ts')).length === 0).toBe(allowed);
  });
});

describe('auditType exception markers', () => {
  it('knows exactly the three marker kinds', () => {
    expect([...EXCEPTION_KINDS]).toEqual(['icon', 'adaptive-metric', 'svg-scaled']);
  });

  it.each([
    ['css', 'a { font-size: 1rem; /* type-exception: icon */ }', 'fixture.css'],
    ['css', 'a {\n  /* type-exception: icon */\n  font-size: 1rem;\n}', 'fixture.css'],
    ['ts', 'const style = {fontSize: 1}; // type-exception: icon', 'fixture.ts'],
    ['ts', '// type-exception: icon\nconst style = {fontSize: 1};', 'fixture.ts'],
    ['html', '<!-- type-exception: svg-scaled -->\n<text font-size="12">x</text>', 'fixture.svelte'],
    ['html', '<text font-size="12">x</text> <!-- type-exception: svg-scaled -->', 'fixture.vue'],
  ])('accepts a marker in %s syntax: %s', async (_syntax, source, file) => {
    expect(await violationLines(source, file)).toEqual([]);
  });

  it('rejects an unknown marker kind', async () => {
    expect(await violationLines('/* type-exception: big */\nfont-size: 1rem;')).toEqual([1, 2]);
  });

  it('lets one marker cover a run of font declarations, including those that stylelint puts between them', async () => {
    const adaptive =
      'a {\n  /* type-exception: adaptive-metric */\n  font-size: clamp(var(--mndw-type-body-size), 9cqmin, '
      + 'var(--mndw-type-metric-size));\n  font-weight: var(--mndw-type-metric-weight);\n  line-height: 1.15;\n}';
    const icon =
      'a {\n  /* type-exception: icon */\n  font-size: 1.125rem;\n  font-family: inherit;\n  line-height: 1;\n}';

    expect(await violationLines(adaptive)).toEqual([]);
    expect(await violationLines(icon)).toEqual([]);
  });

  it('ends the run at the first non-font declaration', async () => {
    const source = 'a {\n  /* type-exception: icon */\n  font-size: 1rem;\n  color: red;\n  font-weight: 700;\n}';

    expect(await violationLines(source)).toEqual([5]);
  });

  it('covers a one-line style attribute and its declarations', async () => {
    const source = '<!-- type-exception: adaptive-metric -->\n'
      + `<div style="${ADAPTIVE_STYLE}">`
      + '</div>\n<div style="line-height: 2"></div>';

    expect(await violationLines(source, 'fixture.svelte')).toEqual([3]);
  });
});

describe('auditType marker coverage', () => {
  // dprint's `markup.maxAttrsPerLine: 1` puts every attribute of an element on its own line.
  it.each([
    [
      'a style attribute on an adaptive-metric element',
      [
        '<!-- type-exception: adaptive-metric -->',
        '<span',
        '  class="speed"',
        `  style="${ADAPTIVE_STYLE}"`,
        '>',
        '  {value}',
        '</span>',
        '<span',
        '  class="unit"',
        '  style="line-height: 2"',
        '>',
        '</span>',
      ],
      [10],
    ],
    [
      'an SVG attribute',
      [
        '<!-- type-exception: svg-scaled -->',
        '<text',
        '  x={cx}',
        '  y={cy}',
        '  font-size="12"',
        '>',
        '  {label}',
        '</text>',
        '<text',
        '  x={cx}',
        '  font-size="9"',
        '>',
        '</text>',
      ],
      [11],
    ],
  ])('covers %s on a multi-line element, not the next element', async (_name, lines, expected) => {
    expect(await violationLines(lines.join('\n'), 'fixture.svelte')).toEqual(expected);
  });

  it('does not end a tag at a > inside quotes, braces or an arrow', async () => {
    const source = [
      '<!-- type-exception: svg-scaled -->',
      '<text',
      '  title="a > b"',
      '  on:click={() => go()}',
      '  font-size="12"',
      '>',
      '</text>',
    ].join('\n');

    expect(await violationLines(source, 'fixture.svelte')).toEqual([]);
  });
});

describe('auditType marker validity', () => {
  it('accepts a comment marker inside a Lit template, which stripComments leaves as text', async () => {
    const css = [
      'static styles = css`',
      '  .gear {',
      '    /* type-exception: icon */',
      '    font-size: 1.125rem;',
      '    line-height: 1;',
      '  }',
      '`;',
    ].join('\n');
    const svgTemplate = [
      'const render = () => {',
      '  return svg`',
      '    <!-- type-exception: svg-scaled -->',
      '    <text x=${x} font-size="12">${label}</text>',
      '    <text x=${x} font-size="9">${label}</text>',
      '  `;',
      '};',
    ].join('\n');

    expect(await violationLines(css, 'fixture.ts')).toEqual([]);
    expect(await violationLines(svgTemplate, 'fixture.ts')).toEqual([5]);
  });
});

describe('auditType marker scope', () => {
  it('covers only the marked line when a tag never closes', async () => {
    const source = [
      '// type-exception: icon',
      '<b style="font-size: 1rem" title={a',
      'el.style.fontSize = \'9px\';',
      'el.style.fontWeight = 700;',
    ].join('\n');

    expect(await violationLines(source, 'fixture.ts')).toEqual([3, 4]);
  });

  it('covers only the value of a declaration that spans lines, not the call body around it', async () => {
    const multiLine = [
      'a {',
      '  /* type-exception: adaptive-metric */',
      '  font-size: clamp(',
      '    var(--mndw-type-body-size),',
      '    9cqmin,',
      '    var(--mndw-type-metric-size)',
      '  );',
      '  line-height: 1.15;',
      '}',
    ].join('\n');
    const call = [
      '// type-exception: svg-scaled',
      'labels.attr(\'font-size\', 12).call((g) => {',
      '  g.attr(\'font-weight\', 700);',
      '  g.selectAll(\'text\').attr(\'font-size\', 9);',
      '});',
      'other.attr(\'font-size\', 8);',
    ].join('\n');

    expect(await violationLines(multiLine)).toEqual([]);
    expect(await violationLines(call, 'fixture.ts')).toEqual([3, 4, 6]);
  });

  it.each([
    ['a plain string', 'const doc = \'use type-exception: icon\';\nel.style.fontSize = \'9px\';', 'fixture.ts'],
    [
      'a comment in a single-quoted string',
      'const s = \'/* type-exception: icon */\';\nel.style.fontSize = \'9px\';',
      'fixture.ts',
    ],
    [
      'a comment in a double-quoted string',
      'const s = "<!-- type-exception: svg-scaled -->";\ntext.attr(\'font-size\', 9);',
      'fixture.ts',
    ],
    [
      'a comment in an untagged template',
      'const s = `use /* type-exception: icon */ to mark`;\nel.style.fontSize = \'9px\';',
      'fixture.ts',
    ],
    [
      'a comment in an attribute value',
      '<p title="/* type-exception: icon */"></p>\n<p style="font-size: 9px">',
      'fixture.svelte',
    ],
  ])('accepts a marker only in a comment, not in %s', async (_name, source, file) => {
    expect(await violationLines(source, file)).toEqual([2]);
  });

  it.each([
    ['an allowed declaration', '/* type-exception: icon */\nfont-size: inherit;', [1]],
    ['a blank line', '/* type-exception: icon */\n\nfont-size: 1rem;', [1, 3]],
    ['an old token', '/* type-exception: icon */\nfont-size: var(--mndw-text-sm);', [1, 2]],
  ])('reports a marker that covers no font declaration: %s', async (_name, source, expected) => {
    expect(await violationLines(source)).toEqual(expected);
  });
});

describe('auditType scope', () => {
  it('excludes test files and end-to-end fixtures', async () => {
    const root = await makeFixture('font-size: 12px', 'component.test.ts');
    const fixtureRoot = await makeFixture('font-size: 12px', 'frontend/ui/e2e/fixtures/component.ts');

    expect(auditType({roots: [root]}).violations).toEqual([]);
    expect(auditType({roots: [fixtureRoot]}).violations).toEqual([]);
  });

  it('runs from a checkout path with a space, #, and non-ASCII letters', async () => {
    const root = await makeScriptCheckout();

    for (
      const directory of [
        'frontend/ui/src',
        'frontend/host/src',
        'plugins/builtin',
        'plugins/examples',
        'tooling/cli/templates',
      ]
    ) {
      await mkdir(join(root, directory), {recursive: true});
    }

    const result = spawnSync(
      process.execPath,
      [join(root, 'build/scripts/audit-type.mjs')],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('type audit: 0 violations');
  });

  it('has no violations in the repository', () => {
    expect(auditType().violations).toEqual([]);
  });
});
