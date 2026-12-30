import {type ChildProcess} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import crossSpawn from 'cross-spawn';

import {ManifestValidationError, parseJsonDocument, validateManifest} from '@mndw/sdk-internal';
import {sharedDependencyVersions} from '@mndw/sdk-internal/shared-dependencies';

import {CliError} from './errors.js';
import {type PluginFramework} from './framework.js';
import {cliPackageRoot} from './cli-package-root.js';
import {resolveSdkVersion} from './lock.js';
import {detectPackageManager} from './package-manager.js';
import {
  PNPM_ALLOWED_BUILDS,
  PNPM_PLUGIN_WORKSPACE_YAML,
  PNPM_WORKSPACE_FILE,
  pnpmRequiresBuildApproval,
  pnpmVersionFromUserAgent,
  pnpmWorkspaceRoot,
} from './pnpm-workspace.js';
import {promptFramework} from './prompt-framework.js';

/** Repo root, relative to this module (`src/` → `cli/` → `tooling/` → root). */
const CLI_PACKAGE_ROOT = cliPackageRoot();
const REPO_ROOT = resolve(CLI_PACKAGE_ROOT, '..', '..');
/** On-disk manifest schema, referenced by in-repo scaffolds for editor validation. */
const SDK_SCHEMA_PATH = resolve(REPO_ROOT, 'frontend', 'sdk', 'manifest.schema.json');
/** Renderable template roots: one per framework and per backend starter, plus the shared `i18n` catalogs. */
const TEMPLATES_DIR = resolve(CLI_PACKAGE_ROOT, 'templates');
/** This CLI's own manifest, the single source of generated dependency version ranges. */
const CLI_PACKAGE_JSON = resolve(CLI_PACKAGE_ROOT, 'package.json');
/** Starter names accepted by `--backend`; each one adds backend files to any framework's frontend. */
const BACKEND_STARTERS = ['sh', 'go', 'cpp', 'c', 'lua', 'nim'] as const;
/** Locales of the starter catalogs, `templates/i18n/<locale>.json`. */
const I18N_LOCALES = ['en', 'ru'] as const;
/** Prefix of a new plugin's package name; the project's own npm scope is not borrowed. */
const PLUGIN_PACKAGE_PREFIX = 'mndw-plugin-';
/** Markers around template text that exists only with, or only without, a backend starter. */
const BACKEND_ONLY_START = '__MNDW_BACKEND_ONLY_START__';
const BACKEND_ONLY_END = '__MNDW_BACKEND_ONLY_END__';
const NO_BACKEND_START = '__MNDW_NO_BACKEND_START__';
const NO_BACKEND_END = '__MNDW_NO_BACKEND_END__';
/** Scripts every generated plugin gets; backend templates may override individual entries. */
const BASE_SCRIPTS = {
  dev: 'mndw dev .',
  validate: 'mndw validate .',
  zip: 'mndw zip .',
  test: 'vitest run',
} as const;

export type BackendStarter = (typeof BACKEND_STARTERS)[number];

function isBackendStarter(value: string): value is BackendStarter {
  return (BACKEND_STARTERS as readonly string[]).includes(value);
}

export interface CreateOptions {
  readonly name: string;
  /** Defaults to `widget`. */
  readonly type?: 'widget' | 'page';
  /** Defaults to `svelte`. */
  readonly framework?: PluginFramework;
  /** Resolved absolute destination directory. */
  readonly outDir: string;
  /** Human label; defaults to a title-cased `name`. */
  readonly label?: string;
  /** Page route (page type only); defaults to `/<name>`. */
  readonly route?: string;
  /** Backend starter runtime. Omit for no backend. */
  readonly backend?: BackendStarter;
}

interface NormalizedOptions {
  readonly name: string;
  readonly type: 'widget' | 'page';
  readonly framework: PluginFramework;
  readonly outDir: string;
  readonly label: string;
  readonly description: string;
  readonly route: string;
  readonly backend?: BackendStarter;
}

export interface GeneratedFile {
  /** POSIX path relative to the plugin directory. */
  readonly path: string;
  readonly contents: string;
  /** true → written with the executable bit set (backend commands). */
  readonly executable?: boolean;
}

export interface CreatePlan {
  readonly name: string;
  readonly type: 'widget' | 'page';
  readonly framework: PluginFramework;
  readonly label: string;
  readonly route: string;
  readonly outDir: string;
  readonly files: readonly GeneratedFile[];
}

/** Title-cases a hyphenated plugin name (`my-cool-widget` → `My Cool Widget`). */
export function toLabel(name: string): string {
  return name
    .split('-')
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function normalize(options: CreateOptions): NormalizedOptions {
  const name = options.name;

  return {
    name,
    type: options.type ?? 'widget',
    framework: options.framework ?? 'svelte',
    outDir: options.outDir,
    label: options.label ?? toLabel(name),
    description: `A starter ${options.type ?? 'widget'} for ${options.label ?? toLabel(name)}.`,
    route: options.route ?? `/${name}`,
    backend: options.backend,
  };
}

/** True when `outDir` lives inside this workspace, where `workspace:*` deps and the on-disk schema resolve. */
function isInsideRepo(outDir: string): boolean {
  const rel = relative(REPO_ROOT, resolve(outDir));

  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** POSIX-relative `$schema` reference: on-disk path in-repo, installed-package path elsewhere. */
function schemaReference(outDir: string): string {
  if (!isInsideRepo(outDir)) {
    return './node_modules/@mndw/sdk/manifest.schema.json';
  }

  const relativePath = relative(resolve(outDir), SDK_SCHEMA_PATH);

  return relativePath.split(/[/\\]/).join('/');
}

/** The one route every backend starter answers; the frontend calls it as `hello`. */
const HELLO_ROUTE = {id: 'hello', transport: 'http', method: 'GET', path: 'hello'} as const;

/** A service backend block; key order follows the starters' documented manifests. */
function serviceBackend(
  command: string,
  extra: {readonly runtime?: string; readonly hostServices?: Record<string, never>} = {},
): Record<string, unknown> {
  return {
    kind: 'service',
    protocolVersion: 1,
    ...(extra.runtime === undefined ? {} : {runtime: extra.runtime}),
    ...(extra.hostServices === undefined ? {} : {hostServices: extra.hostServices}),
    command,
    routes: [{...HELLO_ROUTE}],
  };
}

/** The manifest `backend` block of each starter, from the plugin name. */
const BACKEND_MANIFESTS: Record<BackendStarter, (name: string) => Record<string, unknown>> = {
  sh: () => ({kind: 'exec', routes: [{...HELLO_ROUTE, command: 'backend/main.sh'}]}),
  go: (name) => serviceBackend(`backend/${name}d`),
  c: (name) => serviceBackend(`backend/${name}`, {runtime: 'native-guest'}),
  cpp: (name) => serviceBackend(`backend/${name}`, {runtime: 'native-guest'}),
  nim: (name) => serviceBackend(`backend/${name}`, {runtime: 'native-guest', hostServices: {}}),
  lua: () => serviceBackend('backend/main.lua', {runtime: 'embedded-lua', hostServices: {}}),
};

/**
 * Builds the manifest object for a scaffold: grid-unit `size` for widgets,
 * `/<name>` route for pages, the catalogs, and the fixed hello route of the chosen backend starter.
 */
export function buildManifest(options: CreateOptions): Record<string, unknown> {
  const normalized = normalize(options);

  const manifest: Record<string, unknown> = {
    $schema: schemaReference(normalized.outDir),
    manifestVersion: 1,
    name: normalized.name,
    version: '0.1.0',
    type: normalized.type,
    label: normalized.label,
    description: normalized.description,
    entry: 'index.js',
  };

  if (normalized.type === 'widget') {
    manifest.size = {w: 4, h: 3, minW: 2, minH: 2};
  } else {
    manifest.route = normalized.route;
  }

  manifest.i18n = {
    defaultLocale: 'en',
    locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
  };

  if (normalized.backend !== undefined) {
    manifest.backend = BACKEND_MANIFESTS[normalized.backend](normalized.name);
  }

  return manifest;
}

interface CliMetadata {
  readonly version: string;
  readonly uiRange: string;
  readonly uiWrapperRanges: Record<'svelte' | 'vue' | 'angular', string>;
  readonly svelteRange: string;
  readonly svelteVitePluginRange: string;
  readonly vueRange: string;
  readonly vueVitePluginRange: string;
  readonly angular: Record<string, string>;
  readonly viteRange: string;
  readonly vitestRange: string;
  readonly happyDomRange: string;
}

interface CliPackageMetadata {
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const UI_WORKSPACE_PACKAGES = {
  '@mndw/ui': 'frontend/ui',
  '@mndw/ui-svelte': 'frontend/ui-svelte',
  '@mndw/ui-vue': 'frontend/ui-vue',
  '@mndw/ui-angular': 'frontend/ui-angular',
} as const;

function packageRange(
  name: string,
  dependencies: Record<string, string>,
  devDependencies: Record<string, string>,
): string {
  const range = dependencies[name] ?? devDependencies[name];

  if (range === undefined) {
    throw new CliError(`CLI package is missing dependency range for ${name}`);
  }

  return range;
}

function publishedWorkspaceRange(name: keyof typeof UI_WORKSPACE_PACKAGES, range: string): string {
  if (!range.startsWith('workspace:')) {
    return range;
  }

  const protocolRange = range.slice('workspace:'.length);

  if (protocolRange !== '*' && protocolRange !== '^' && protocolRange !== '~') {
    throw new CliError(`CLI package has unsupported workspace range for ${name}: ${range}`);
  }

  const packageJsonPath = resolve(REPO_ROOT, UI_WORKSPACE_PACKAGES[name], 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {version?: string};
  const version = packageJson.version;

  if (version === undefined || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new CliError(`Workspace package ${name} must declare an exact semver version`);
  }

  if (protocolRange === '*') {
    return version;
  }

  return `${protocolRange}${version}`;
}

function caretRange(name: string, value: string | undefined): string {
  if (value === undefined || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value)) {
    throw new CliError(`CLI package devDependency ${name} must be an exact semver version`);
  }

  return `^${value}`;
}

export function readCliMetadata(metadata?: CliPackageMetadata): CliMetadata {
  const parsed = metadata ?? JSON.parse(readFileSync(CLI_PACKAGE_JSON, 'utf8')) as CliPackageMetadata;

  const dependencies = parsed.dependencies ?? {};
  const devDependencies = parsed.devDependencies ?? {};
  const svelteRange = packageRange('svelte', dependencies, devDependencies);
  const uiRange = publishedWorkspaceRange('@mndw/ui', packageRange('@mndw/ui', dependencies, devDependencies));
  const uiWrapperRanges = {
    svelte: publishedWorkspaceRange(
      '@mndw/ui-svelte',
      packageRange('@mndw/ui-svelte', dependencies, devDependencies),
    ),
    vue: publishedWorkspaceRange('@mndw/ui-vue', packageRange('@mndw/ui-vue', dependencies, devDependencies)),
    angular: publishedWorkspaceRange(
      '@mndw/ui-angular',
      packageRange('@mndw/ui-angular', dependencies, devDependencies),
    ),
  };

  return {
    version: parsed.version ?? '0.0.0',
    uiRange,
    uiWrapperRanges,
    svelteRange,
    svelteVitePluginRange: packageRange('@sveltejs/vite-plugin-svelte', dependencies, devDependencies),
    vueRange: packageRange('vue', dependencies, devDependencies),
    vueVitePluginRange: packageRange('@vitejs/plugin-vue', dependencies, devDependencies),
    angular: {
      '@angular/core': packageRange('@angular/core', dependencies, devDependencies),
      '@angular/common': packageRange('@angular/common', dependencies, devDependencies),
      '@angular/platform-browser': packageRange('@angular/platform-browser', dependencies, devDependencies),
      '@angular/compiler': packageRange('@angular/compiler', dependencies, devDependencies),
      'zone.js': packageRange('zone.js', dependencies, devDependencies),
      'typescript': packageRange('typescript', dependencies, devDependencies),
    },
    viteRange: packageRange('vite', dependencies, devDependencies),
    vitestRange: caretRange('vitest', packageRange('vitest', dependencies, devDependencies)),
    happyDomRange: caretRange('happy-dom', packageRange('happy-dom', dependencies, devDependencies)),
  };
}

interface PackageMetadata {
  readonly scripts?: Record<string, string>;
  readonly mndw?: Record<string, unknown>;
}

/** Builds the scaffold's `package.json`: everything a plugin needs is build/type-only, so the
 * tooling lives in `devDependencies` (the packed artifact never ships these). */
function buildPackageJson(normalized: NormalizedOptions, metadata: PackageMetadata = {}): Record<string, unknown> {
  const inside = isInsideRepo(normalized.outDir);
  const cli = readCliMetadata();
  const sharedVersions = sharedDependencyVersions();
  const sdkRange = inside ? 'workspace:*' : `^${resolveSdkVersion()}`;

  const devDependencies: Record<string, string> = {
    '@mndw/sdk': sdkRange,
    '@mndw/cli': inside ? 'workspace:*' : `^${cli.version}`,
    '@rci-tools/core': caretRange('@rci-tools/core', sharedVersions['@rci-tools/core']),
    'rxjs': caretRange('rxjs', sharedVersions.rxjs),
    'happy-dom': cli.happyDomRange,
    'vitest': cli.vitestRange,
  };

  const dependencies: Record<string, string> = {};

  if (normalized.framework === 'svelte') {
    dependencies['@mndw/ui'] = inside ? 'workspace:*' : cli.uiRange;
    dependencies['@mndw/ui-svelte'] = inside ? 'workspace:*' : cli.uiWrapperRanges.svelte;
    devDependencies.svelte = cli.svelteRange;
    devDependencies['@sveltejs/vite-plugin-svelte'] = cli.svelteVitePluginRange;
    devDependencies.vite = cli.viteRange;
  } else if (normalized.framework === 'vue') {
    dependencies['@mndw/ui'] = inside ? 'workspace:*' : cli.uiRange;
    dependencies['@mndw/ui-vue'] = inside ? 'workspace:*' : cli.uiWrapperRanges.vue;
    devDependencies.vue = cli.vueRange;
    devDependencies['@vitejs/plugin-vue'] = cli.vueVitePluginRange;
    devDependencies.vite = cli.viteRange;
  } else if (normalized.framework === 'angular') {
    dependencies['@mndw/ui'] = inside ? 'workspace:*' : cli.uiRange;
    dependencies['@mndw/ui-angular'] = inside ? 'workspace:*' : cli.uiWrapperRanges.angular;

    Object.assign(devDependencies, cli.angular);
  }

  return {
    name: `${PLUGIN_PACKAGE_PREFIX}${normalized.name}`,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: {...BASE_SCRIPTS, ...metadata.scripts},
    ...(metadata.mndw === undefined ? {} : {mndw: metadata.mndw}),
    ...(Object.keys(dependencies).length === 0 ? {} : {dependencies}),
    devDependencies,
  };
}

interface TemplateSection {
  readonly start: string;
  readonly end: string;
  /** true → the section exists only with a backend; false → only without one. */
  readonly withBackend: boolean;
}

const TEMPLATE_SECTIONS: readonly TemplateSection[] = [
  {start: BACKEND_ONLY_START, end: BACKEND_ONLY_END, withBackend: true},
  {start: NO_BACKEND_START, end: NO_BACKEND_END, withBackend: false},
];

function isMarkerLine(line: string, token: string): boolean {
  return new RegExp(`^(?://\\s*${token}\\s*|/\\*\\s*${token}\\s*\\*/|<!--\\s*${token}\\s*-->)$`).test(line);
}

function stripTemplateSections(contents: string, hasBackend: boolean, templatePath: string): string {
  const kept: string[] = [];
  let open: TemplateSection | undefined;

  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    const marker = TEMPLATE_SECTIONS.find(
      (section) => trimmed.includes(section.start) || trimmed.includes(section.end),
    );

    if (marker === undefined) {
      if (open === undefined || open.withBackend === hasBackend) {
        kept.push(line);
      }

      continue;
    }

    const token = trimmed.includes(marker.start) ? marker.start : marker.end;

    if (!isMarkerLine(trimmed, token)) {
      throw new CliError(`Template ${templatePath}: ${token} must be alone in a comment`);
    }

    if (token === marker.start) {
      if (open !== undefined) {
        throw new CliError(`Template ${templatePath}: ${marker.start} starts inside another section`);
      }

      open = marker;
      continue;
    }

    if (open !== marker) {
      throw new CliError(`Template ${templatePath}: ${marker.end} ends without ${marker.start}`);
    }

    open = undefined;
  }

  if (open !== undefined) {
    throw new CliError(`Template ${templatePath}: ${open.start} is not closed`);
  }

  return kept.join('\n');
}

function renderPlaceholders(contents: string, normalized: NormalizedOptions, templatePath: string): string {
  const replaced = contents
    .replaceAll('__MNDW_LABEL__', normalized.label)
    .replaceAll('__MNDW_DESCRIPTION__', normalized.description)
    .replaceAll('__MNDW_NAME__', normalized.name)
    .replaceAll('__MNDW_ROUTE__', normalized.route)
    .replaceAll('__MNDW_SCHEMA__', schemaReference(normalized.outDir));

  return stripTemplateSections(replaced, normalized.backend !== undefined, templatePath);
}

/** Collects a template directory's files as plugin-relative POSIX paths. */
function walkTemplate(dir: string, prefix: string): {rel: string; abs: string}[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
    const abs = join(dir, entry.name);
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;

    return entry.isDirectory() ? walkTemplate(abs, rel) : [{rel, abs}];
  });
}

function templateOutputPath(path: string): string {
  return path
    .split('/')
    .map((part) => part === 'gitignore' ? '.gitignore' : part)
    .join('/');
}

/** Renders one template folder (a framework or a backend starter); `skip` names files the caller generates itself. */
function renderTemplateDir(
  folder: string,
  normalized: NormalizedOptions,
  skip: readonly string[] = [],
): GeneratedFile[] {
  return walkTemplate(join(TEMPLATES_DIR, folder), '')
    .filter(({rel}) => !skip.includes(rel))
    .map(({rel, abs}) => ({
      path: renderPlaceholders(templateOutputPath(rel), normalized, rel),
      contents: renderPlaceholders(readFileSync(abs, 'utf8'), normalized, rel),
    }));
}

/**
 * The catalogs every starter shares, written as `i18n/<locale>.json`. The backend texts live in a file of their own
 * and join the catalog only with a backend, so a plugin never ships texts that no code uses.
 */
function renderCatalogs(normalized: NormalizedOptions): GeneratedFile[] {
  return I18N_LOCALES.map((locale) => {
    const parts = [`${locale}.json`, ...(normalized.backend === undefined ? [] : [`backend.${locale}.json`])];
    const catalog: Record<string, unknown> = {};

    for (const part of parts) {
      const text = readFileSync(join(TEMPLATES_DIR, 'i18n', part), 'utf8');

      Object.assign(
        catalog,
        JSON.parse(renderPlaceholders(text, normalized, `i18n/${part}`)) as Record<string, unknown>,
      );
    }

    return {path: `i18n/${locale}.json`, contents: `${JSON.stringify(catalog, null, 2)}\n`};
  });
}

/** A backend starter's `package.json` holds only its scripts and `mndw` block; the rest is generated. */
function backendPackageMetadata(normalized: NormalizedOptions): PackageMetadata {
  const backend = normalized.backend;
  const path = backend === undefined ? undefined : join(TEMPLATES_DIR, backend, 'package.json');

  if (backend === undefined || path === undefined || !existsSync(path)) {
    return {};
  }

  const contents = renderPlaceholders(readFileSync(path, 'utf8'), normalized, `${backend}/package.json`);

  return JSON.parse(contents) as PackageMetadata;
}

/** Commands of `exec` routes: the files a backend starter ships that must run directly. */
function executableCommands(backend: Record<string, unknown> | undefined): readonly string[] {
  if (backend?.kind !== 'exec') {
    return [];
  }

  return (backend.routes as readonly {readonly command: string}[]).map((route) => route.command);
}

/**
 * Produces the full in-memory file plan for a new plugin — manifest, package, the framework's frontend and the
 * backend starter's files — without touching the filesystem, so it is fully testable in isolation. Three layers
 * fill the plan and no file may come from two of them.
 */
export function planCreate(options: CreateOptions): CreatePlan {
  const normalized = normalize(options);
  const manifest = buildManifest(options);
  const executable = new Set(executableCommands(manifest.backend as Record<string, unknown> | undefined));

  const generated: GeneratedFile[] = [
    {
      path: 'manifest.json',
      contents: `${JSON.stringify(manifest, null, 2)}\n`,
    },
    {
      path: 'package.json',
      contents: `${JSON.stringify(buildPackageJson(normalized, backendPackageMetadata(normalized)), null, 2)}\n`,
    },
  ];
  const files: GeneratedFile[] = [
    ...generated,
    ...renderCatalogs(normalized),
    ...renderTemplateDir(normalized.framework, normalized),
    ...(normalized.backend === undefined ? [] : renderTemplateDir(normalized.backend, normalized, ['package.json'])),
  ].map((file) => executable.has(file.path) ? {...file, executable: true} : file);
  const paths = new Set<string>();

  for (const file of files) {
    if (paths.has(file.path)) {
      throw new CliError(`Templates give ${file.path} twice`);
    }

    paths.add(file.path);
  }

  return {
    name: normalized.name,
    type: normalized.type,
    framework: normalized.framework,
    label: normalized.label,
    route: normalized.route,
    outDir: normalized.outDir,
    files,
  };
}

export interface CreateResult {
  readonly outDir: string;
  readonly plan: CreatePlan;
}

/** Rejects unsupported enum flags before any template lookup or filesystem write. */
function assertSupportedOptions(options: CreateOptions): void {
  const type = options.type ?? 'widget';

  if (type !== 'widget' && type !== 'page') {
    throw new CliError(`Invalid --type "${type}": expected "widget" or "page"`);
  }

  const framework = options.framework ?? 'svelte';

  if (framework !== 'vanilla' && framework !== 'svelte' && framework !== 'vue' && framework !== 'angular') {
    throw new CliError(
      `Invalid --framework "${framework}": expected "vanilla", "svelte", "vue", or "angular"`,
    );
  }

  if (options.backend !== undefined && !isBackendStarter(options.backend)) {
    throw new CliError(
      `Invalid --backend "${String(options.backend)}": expected "sh", "go", "cpp", "c", "lua" or "nim"`,
    );
  }
}

/** Creates `dir` and any missing ancestors, recording each newly created directory for rollback. */
function ensureDir(dir: string, created: string[]): void {
  if (existsSync(dir)) {
    return;
  }

  ensureDir(dirname(dir), created);
  mkdirSync(dir);
  created.push(dir);
}

function writePlan(outDir: string, plan: CreatePlan): void {
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];

  try {
    ensureDir(outDir, createdDirs);

    for (const file of plan.files) {
      const dest = join(outDir, file.path);

      ensureDir(dirname(dest), createdDirs);
      writeFileSync(dest, file.contents);
      createdFiles.push(dest);

      if (file.executable === true) {
        chmodSync(dest, 0o755);
      }
    }
  } catch (error) {
    for (const file of createdFiles.reverse()) {
      rmSync(file, {force: true});
    }

    for (const dir of createdDirs.reverse()) {
      rmSync(dir, {recursive: true, force: true});
    }

    throw error;
  }
}

/**
 * Scaffolds a new plugin on disk. Validates flags and the generated manifest (via the SDK schema — the
 * single authority for name/route rules) and refuses a non-empty destination, all before writing. Any
 * write failure rolls back only the files and directories this invocation created.
 */
export function createPlugin(options: CreateOptions): CreateResult {
  assertSupportedOptions(options);

  const plan = planCreate(options);
  const outDir = resolve(options.outDir);
  const manifestFile = plan.files.find((file) => file.path === 'manifest.json');

  try {
    validateManifest(parseJsonDocument(manifestFile === undefined ? '{}' : manifestFile.contents, 'manifest.json'));
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      throw new CliError(`Cannot create plugin "${options.name}": ${error.message}`);
    }

    throw error;
  }

  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new CliError(`Refusing to write: ${outDir} already exists and is not empty`);
  }

  writePlan(outDir, plan);

  return {outDir, plan};
}

export interface CreateCommandOptions extends CreateOptions {
  /** Skip dependency installation outside the repository. */
  readonly noInstall?: boolean;
}

export interface CreateDependencies {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream & {readonly isTTY?: boolean};
  readonly stdout?: NodeJS.WritableStream & {readonly isTTY?: boolean};
  readonly spawn?: (command: string, args: string[], options: {cwd: string; stdio: 'inherit'}) => ChildProcess;
  /** Version of the pnpm on PATH, asked only when pnpm came from a lockfile rather than the invoking agent. */
  readonly pnpmVersion?: (cwd: string) => string | undefined;
}

/** A corepack shim may fetch a pinned pnpm first; past this the version counts as unknown and nothing is written. */
const PNPM_VERSION_TIMEOUT_MS = 10_000;

function readPathPnpmVersion(cwd: string): string | undefined {
  const probe = crossSpawn.sync('pnpm', ['--version'], {cwd, encoding: 'utf8', timeout: PNPM_VERSION_TIMEOUT_MS});

  return probe.status === 0 ? probe.stdout.trim() : undefined;
}

/**
 * pnpm 11 and later fail the first install of a new plugin over the CLI's build tools' install scripts, so the
 * plugin gets a workspace file that approves them. A plugin inside an existing pnpm workspace installs under that
 * workspace's root file, and a file of its own there would split it off into a separate workspace, so it gets the
 * command for the root instead.
 */
function writePnpmBuildApprovals(
  outDir: string,
  dependencies: CreateDependencies,
  stdout: NodeJS.WritableStream,
): void {
  const userAgent = (dependencies.env ?? process.env).npm_config_user_agent;
  const version = pnpmVersionFromUserAgent(userAgent) ?? (dependencies.pnpmVersion ?? readPathPnpmVersion)(outDir);

  if (version === undefined || !pnpmRequiresBuildApproval(version)) {
    return;
  }

  const workspaceRoot = pnpmWorkspaceRoot(outDir);

  if (workspaceRoot !== undefined) {
    stdout.write(
      `This plugin installs as part of the pnpm workspace at ${workspaceRoot}; if pnpm stops with `
        + `ERR_PNPM_IGNORED_BUILDS, run "pnpm approve-builds ${PNPM_ALLOWED_BUILDS.join(' ')}" there.\n`,
    );

    return;
  }

  const file = join(outDir, PNPM_WORKSPACE_FILE);

  writeFileSync(file, PNPM_PLUGIN_WORKSPACE_YAML, {flag: 'wx'});
  stdout.write(`Wrote ${file}: it lets pnpm run the install scripts of ${PNPM_ALLOWED_BUILDS.join(' and ')}.\n`);
}

function runInstall(
  command: string,
  cwd: string,
  spawn: NonNullable<CreateDependencies['spawn']>,
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    let child: ChildProcess;

    try {
      child = spawn(command, ['install'], {cwd, stdio: 'inherit'});
    } catch (error) {
      const detail = error instanceof Error ? `: ${error.message}` : '';

      rejectPromise(new CliError(`Failed to run ${command} install${detail}`));

      return;
    }

    child.once(
      'error',
      (error) => {
        rejectPromise(new CliError(`Failed to run ${command} install: ${error.message}`));
      },
    );
    child.once(
      'close',
      (code, signal) => {
        if (code === 0) {
          resolvePromise();

          return;
        }

        const reason = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`;

        rejectPromise(new CliError(`${command} install failed with ${reason}`));
      },
    );
  });
}

/** Scaffolds a plugin, prompts for framework when interactive, and installs outside-repository dependencies. */
export async function create(
  options: CreateCommandOptions,
  dependencies: CreateDependencies = {},
): Promise<CreateResult> {
  const stdin = dependencies.stdin ?? process.stdin;
  const stdout = dependencies.stdout ?? process.stdout;
  let framework = options.framework;

  if (framework === undefined) {
    framework = stdin.isTTY === true && stdout.isTTY === true
      ? await promptFramework({input: stdin, output: stdout})
      : 'svelte';
  }

  const result = createPlugin({...options, framework});

  if (isInsideRepo(result.outDir)) {
    stdout.write('Run pnpm install from the repository root.\n');

    return result;
  }

  const command = detectPackageManager({env: dependencies.env, cwd: dependencies.cwd});

  if (command === 'pnpm') {
    writePnpmBuildApprovals(result.outDir, dependencies, stdout);
  }

  if (options.noInstall !== true) {
    const spawn = dependencies.spawn ?? crossSpawn;

    await runInstall(command, result.outDir, spawn);
  }

  return result;
}
