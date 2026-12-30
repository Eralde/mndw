import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';
import {generatedFiles, readElements} from './generate-elements.js';

const UI_ROOT = resolve(import.meta.dirname, '..');
const REPO_ROOT = resolve(UI_ROOT, '../..');
const FIXTURE_ROOT = join(UI_ROOT, 'scripts/fixtures/elements-types');
const temporaryRoots: string[] = [];

const source = (registry: string, property: string, event: string): string => `
export class Probe extends HTMLElement {
  public static readonly properties = {${property}};
  public label = 'probe';
  public internalState = false;
  public emit(): void { ${event} }
}
const REGISTRY: [string, CustomElementConstructor][] = [${registry}];
`;

const fixtureRoot = (contents: string): string => {
  const root = mkdtempSync(join(tmpdir(), 'mndw-elements-'));

  temporaryRoots.push(root);
  mkdirSync(join(root, 'src'));
  writeFileSync(
    join(root, 'tsconfig.build.json'),
    JSON.stringify({compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
    }}),
  );
  writeFileSync(join(root, 'src/index.ts'), contents);

  return root;
};

const checkerRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'mndw-template-types-'));

  temporaryRoots.push(root);
  mkdirSync(join(root, 'node_modules/@mndw'), {recursive: true});
  symlinkSync(join(REPO_ROOT, 'frontend/ui'), join(root, 'node_modules/@mndw/ui'), 'dir');
  symlinkSync(join(REPO_ROOT, 'frontend/ui-svelte'), join(root, 'node_modules/@mndw/ui-svelte'), 'dir');
  symlinkSync(join(REPO_ROOT, 'frontend/ui-vue'), join(root, 'node_modules/@mndw/ui-vue'), 'dir');
  symlinkSync(join(REPO_ROOT, 'frontend/ui-svelte/node_modules/svelte'), join(root, 'node_modules/svelte'), 'dir');
  symlinkSync(join(REPO_ROOT, 'frontend/ui-vue/node_modules/vue'), join(root, 'node_modules/vue'), 'dir');

  for (const name of ['Good.svelte', 'Bad.svelte', 'Good.vue', 'Bad.vue']) {
    writeFileSync(join(root, name), readFileSync(join(FIXTURE_ROOT, name), 'utf8'));
  }

  writeFileSync(
    join(root, 'tsconfig.svelte.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
      },
      include: ['Good.svelte', 'Bad.svelte'],
    }),
  );
  writeFileSync(
    join(root, 'tsconfig.vue.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      vueCompilerOptions: {
        checkUnknownProps: true,
        checkUnknownEvents: true,
        checkUnknownComponents: true,
        dataAttributes: ['data-*'],
      },
      include: ['Good.vue', 'Bad.vue'],
    }),
  );

  return root;
};

const unsupportedForms = [
  {
    name: 'inherited properties',
    contents: `
class Base extends HTMLElement {
  public static readonly properties = {label: {attribute: 'label'}};
  public label = 'probe';
}
export class Probe extends Base {}
const REGISTRY: [string, CustomElementConstructor][] = [['mndw-probe', Probe]];
`,
    message: 'no static properties or observedAttributes field found',
  },
  {
    name: 'properties getter',
    contents: `
export class Probe extends HTMLElement {
  public static get properties() { return {label: {attribute: 'label'}}; }
  public label = 'probe';
}
const REGISTRY: [string, CustomElementConstructor][] = [['mndw-probe', Probe]];
`,
    message: 'no static properties or observedAttributes field found',
  },
  {
    name: 'observedAttributes getter',
    contents: `
export class Probe extends HTMLElement {
  public static get observedAttributes() { return ['label']; }
  public label = 'probe';
}
const REGISTRY: [string, CustomElementConstructor][] = [['mndw-probe', Probe]];
`,
    message: 'no static properties or observedAttributes field found',
  },
  {
    name: 'custom Event subclass',
    contents: `
class ProbeEvent extends Event {}
export class Probe extends HTMLElement {
  public static readonly properties = {label: {attribute: 'label'}};
  public label = 'probe';
  public emit(): void { this.dispatchEvent(new ProbeEvent('mndwprobe')); }
}
const REGISTRY: [string, CustomElementConstructor][] = [['mndw-probe', Probe]];
`,
    message: 'event constructor not understood: ProbeEvent',
  },
  {
    name: 'unknown dispatch helper',
    contents: `
function sendEvent(target: EventTarget): void {
  target.dispatchEvent(new CustomEvent('mndwprobe', {detail: 'probe'}));
}
export class Probe extends HTMLElement {
  public static readonly properties = {label: {attribute: 'label'}};
  public label = 'probe';
  public emit(): void { sendEvent(this); }
}
const REGISTRY: [string, CustomElementConstructor][] = [['mndw-probe', Probe]];
`,
    message: 'event dispatch helper not understood: sendEvent',
  },
];

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();

    if (root) {
      rmSync(root, {recursive: true});
    }
  }
});

describe('generated adapter files', () => {
  it('keeps both committed adapter files current', () => {
    const files = generatedFiles();

    for (const [path, content] of files) {
      expect(readFileSync(path, 'utf8')).toBe(content);
    }

    const generated = [...files.values()].join('\n');
    const svelte = files.get(join(UI_ROOT, '../ui-svelte/src/elements.ts')) ?? '';

    expect(generated).not.toContain('\'mndw-select-panel\'');
    expect(generated).not.toContain('\'mndw-column-menu\'');
    expect(svelte).toContain(
      'onmndwrowactivate?: EventHandler<CustomEvent<MndwRowActivateDetail>, MndwTable<any>>',
    );
  }, 30_000);

  it('stops at a registry entry it does not understand', () => {
    const root = fixtureRoot(source('[1, Probe]', 'label: {attribute: \'label\'}', ''));

    expect(() => readElements(root)).toThrow('registry entry not understood');
  });

  it('stops when a registered property has no declared class type', () => {
    const root = fixtureRoot(source('[\'mndw-probe\', Probe]', 'missing: {attribute: \'missing\'}', ''));

    expect(() => readElements(root)).toThrow('mndw-probe: property missing has no declared type');
  });

  it('stops at an untyped public mndw event', () => {
    const root = fixtureRoot(source(
      '[\'mndw-probe\', Probe]',
      'label: {attribute: \'label\'}',
      'this.dispatchEvent(new CustomEvent(\'mndwprobe\', {detail: {value: this.label}}));',
    ));

    expect(() => readElements(root)).toThrow('event mndwprobe needs a declared detail type or @internal');
  });

  it.each(unsupportedForms)('stops at unsupported forms: $name', ({contents, message}) => {
    const root = fixtureRoot(contents);

    expect(() => readElements(root)).toThrow(message);
  });

  it('omits state properties from adapter types', () => {
    const root = fixtureRoot(source(
      '[\'mndw-probe\', Probe]',
      'label: {attribute: \'label\'}, internalState: {state: true}',
      '',
    ));

    expect(readElements(root)[0]?.properties).toEqual([{name: 'label', attribute: 'label', kind: 'string'}]);
  });

  it('omits an untyped mndw event marked @internal', () => {
    const root = fixtureRoot(source(
      '[\'mndw-probe\', Probe]',
      'label: {attribute: \'label\'}',
      'this.dispatchEvent(new CustomEvent(INTERNAL_EVENT, {detail: {value: this.label}}));',
    ));

    writeFileSync(
      join(root, 'src/index.ts'),
      `/** @internal */\nconst INTERNAL_EVENT = 'mndwprobe';\n${readFileSync(join(root, 'src/index.ts'), 'utf8')}`,
    );
    expect(readElements(root)[0]?.events).toEqual([]);
  });
});

describe('Svelte template types', () => {
  it('accepts valid Svelte sample and reports every invalid sample form with svelte-check', () => {
    const root = checkerRoot();
    const result = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'frontend/host/node_modules/svelte-check/bin/svelte-check'),
        '--workspace',
        root,
        '--tsconfig',
        join(root, 'tsconfig.svelte.json'),
        '--output',
        'machine',
      ],
      {cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024},
    );
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(output).toContain('Bad.svelte');
    expect(output).toContain('primarry');
    expect(output).toContain('varient');
    expect(output).toContain('onmndwtabchnage');
    expect(output).toContain('boolean | null | undefined');
    expect(output).not.toMatch(/(?:ERROR|WARNING) "Good\.svelte"/u);
  }, 150_000);
});

describe('Vue template types', () => {
  it('accepts valid Vue sample and reports every invalid sample form with vue-tsc', () => {
    const root = checkerRoot();
    const result = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, 'tooling/cli/node_modules/vue-tsc/bin/vue-tsc.js'),
        '-p',
        join(root, 'tsconfig.vue.json'),
        '--noEmit',
        '--pretty',
        'false',
      ],
      {cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024},
    );
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(output).toContain('Bad.vue');
    expect(output).toContain('primarry');
    expect(output).toContain('varient');
    expect(output.toLowerCase()).toContain('mndwtabchnage');
    expect(output).toContain('boolean | null | undefined');
    expect(output).not.toContain('Good.vue(');
  }, 150_000);
});
