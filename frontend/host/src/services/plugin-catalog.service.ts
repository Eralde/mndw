import {type PluginLifetime, hostValue$} from '../runtime/plugin-lifetime.js';
import {untrack} from 'svelte';
import {SvelteMap} from 'svelte/reactivity';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import type {PluginI18n} from '@mndw/sdk';
import type {PluginManifestI18n} from '@mndw/sdk-internal';
import {type PluginCatalog, parseCatalog} from '@mndw/sdk-internal/catalog';
import {
  formatBytesForLocale,
  formatDurationForLocale,
  formatMessage,
  formatNumberForLocale,
  formatSpeedForLocale,
  normalizeFormatterLocale,
} from '@mndw/sdk-internal/i18n-format';

export type {PluginCatalog};
export type PluginCatalogFallbackStatus = 'primary' | 'default' | 'key';

export interface PluginCatalogSource {
  name: string;
  revision: string;
  baseUrl: string;
  defaultLocale: string;
  locales: Record<string, string>;
}

export interface PluginCatalogState {
  hostLocale: string;
  resolvedCatalogLocale: string;
  primaryCatalog?: PluginCatalog;
  defaultCatalog?: PluginCatalog;
  fallbackStatus: PluginCatalogFallbackStatus;
}

export interface PluginCatalogCell {
  readonly source: PluginCatalogSource;
  readCurrentState(): PluginCatalogState;
  subscribe(callback: () => void): () => void;
  commit(state: PluginCatalogState, notify?: boolean): void;
}

export interface CatalogGeneration {
  readonly token: number;
  readonly targetLocale: string;
  readonly deadline: number;
  readonly promise: Promise<void>;
  add(cell: PluginCatalogCell): void;
  closeEnrollment(): void;
  discard(): void;
  commit(beforeNotify: () => void): void;
}

const CATALOG_TIMEOUT_MS = 3000;

export interface PluginCatalogDeps {
  fetchCatalog?: (url: string) => Promise<PluginCatalog>;
  now?: () => number;
  setTimeout?: typeof globalThis.setTimeout;
  queueMicrotask?: typeof globalThis.queueMicrotask;
}

interface CatalogRuntime {
  readonly catalogSuccessCache: Map<string, PluginCatalog>;
  readonly catalogCells: Set<PluginCatalogCell>;
  activeGeneration: CatalogGeneration | undefined;
  nextGenerationToken: number;
  lastCommittedGenerationToken: number;
  readonly fetchCatalog: (url: string) => Promise<PluginCatalog>;
  readonly now: () => number;
  readonly setTimeout: typeof globalThis.setTimeout;
  readonly queueMicrotask: typeof globalThis.queueMicrotask;
}

function createRuntime(deps: PluginCatalogDeps = {}): CatalogRuntime {
  return {
    catalogSuccessCache: new Map<string, PluginCatalog>(),
    catalogCells: new Set<PluginCatalogCell>(),
    activeGeneration: undefined,
    nextGenerationToken: 0,
    lastCommittedGenerationToken: 0,
    fetchCatalog: deps.fetchCatalog ?? fetchCatalogFromNetwork,
    now: deps.now ?? Date.now,
    setTimeout: deps.setTimeout ?? globalThis.setTimeout.bind(globalThis),
    queueMicrotask: deps.queueMicrotask ?? globalThis.queueMicrotask.bind(globalThis),
  };
}

function cacheKey(source: PluginCatalogSource, locale: string): string {
  return `${source.name}/${source.revision}/${locale}`;
}

function catalogUrl(source: PluginCatalogSource, locale: string): string | undefined {
  const path = source.locales[locale];

  if (path === undefined) {
    return undefined;
  }

  return `${source.baseUrl.replace(/\/$/, '')}/${path}?v=${encodeURIComponent(source.revision)}`;
}

function languageOnly(locale: string): string | undefined {
  return locale.split('-')[0];
}

function resolveCatalogLocale(
  source: Pick<PluginCatalogSource, 'defaultLocale' | 'locales'>,
  targetLocale: string,
): string {
  if (source.locales[targetLocale] !== undefined) {
    return targetLocale;
  }

  const language = languageOnly(targetLocale);

  if (language !== undefined && source.locales[language] !== undefined) {
    return language;
  }

  return source.defaultLocale;
}

async function fetchCatalogFromNetwork(url: string): Promise<PluginCatalog> {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return parseCatalog(await response.json(), url);
}

async function loadCatalog(
  runtime: CatalogRuntime,
  source: PluginCatalogSource,
  locale: string,
  deadline?: number,
): Promise<PluginCatalog> {
  const cached = runtime.catalogSuccessCache.get(cacheKey(source, locale));

  if (cached !== undefined) {
    return cached;
  }

  const url = catalogUrl(source, locale);

  if (url === undefined) {
    throw new Error(`Plugin "${source.name}" does not declare a catalog for ${locale}`);
  }

  try {
    const catalog = await runtime.fetchCatalog(url);

    if (deadline !== undefined && runtime.now() > deadline) {
      throw new Error('catalog request completed after deadline');
    }

    runtime.catalogSuccessCache.set(cacheKey(source, locale), catalog);

    return catalog;
  } catch (error) {
    // Rejections and timeouts intentionally never enter the success cache.
    runtime.catalogSuccessCache.delete(cacheKey(source, locale));

    throw error;
  }
}

function deadlinePromise(runtime: CatalogRuntime, deadline: number): Promise<never> {
  const remaining = Math.max(0, deadline - runtime.now());

  return new Promise((_, reject) => {
    runtime.setTimeout(() => reject(new Error('catalog deadline exceeded')), remaining);
  });
}

async function loadState(
  runtime: CatalogRuntime,
  source: PluginCatalogSource,
  targetLocale: string,
  deadline: number,
): Promise<PluginCatalogState> {
  const resolvedCatalogLocale = resolveCatalogLocale(source, targetLocale);
  const defaultLocale = source.defaultLocale;
  const primaryPromise = loadCatalog(runtime, source, resolvedCatalogLocale, deadline);
  const defaultPromise = resolvedCatalogLocale === defaultLocale
    ? primaryPromise
    : loadCatalog(runtime, source, defaultLocale, deadline);

  const settled = await Promise.race([
    Promise.allSettled([primaryPromise, defaultPromise]),
    deadlinePromise(runtime, deadline),
  ]).catch(() => undefined);

  const primary = Array.isArray(settled) && settled[0]?.status === 'fulfilled'
    ? settled[0].value
    : undefined;
  const defaultCatalog = Array.isArray(settled) && settled[1]?.status === 'fulfilled'
    ? settled[1].value
    : undefined;

  return {
    hostLocale: targetLocale,
    resolvedCatalogLocale,
    ...(primary === undefined ? {} : {primaryCatalog: primary}),
    ...(defaultCatalog === undefined ? {} : {defaultCatalog}),
    fallbackStatus: primary !== undefined ? 'primary' : defaultCatalog !== undefined ? 'default' : 'key',
  };
}

function emptyState(source: PluginCatalogSource, locale: string): PluginCatalogState {
  return {
    hostLocale: locale,
    resolvedCatalogLocale: resolveCatalogLocale(source, locale),
    fallbackStatus: 'key',
  };
}

class CatalogCell implements PluginCatalogCell {
  public readonly source: PluginCatalogSource;
  private readonly state: SvelteMap<'current', PluginCatalogState>;
  private listeners = new Set<() => void>();

  constructor(source: PluginCatalogSource, locale: string) {
    this.source = Object.freeze({...source, locales: Object.freeze({...source.locales})});
    this.state = new SvelteMap<'current', PluginCatalogState>([
      ['current', emptyState(this.source, locale)],
    ]);
  }

  public readCurrentState(): PluginCatalogState {
    const state = this.state.get('current');

    if (state === undefined) {
      throw new Error(`Catalog state is missing for plugin "${this.source.name}"`);
    }

    return state;
  }

  public subscribe(callback: () => void): () => void {
    this.listeners.add(callback);

    return () => {
      this.listeners.delete(callback);
    };
  }

  public commit(state: PluginCatalogState, notify = true): void {
    this.state.set('current', Object.freeze(state));

    if (notify) {
      for (const listener of this.listeners) {
        listener();
      }
    }
  }
}

function createPluginCatalogCellForRuntime(
  runtime: CatalogRuntime,
  source: PluginCatalogSource,
  locale: string,
): PluginCatalogCell {
  const cell = new CatalogCell(source, locale);

  runtime.catalogCells.add(cell);

  if (runtime.activeGeneration !== undefined) {
    runtime.activeGeneration.add(cell);
  }

  return cell;
}

function registerPluginCatalogCellForRuntime(runtime: CatalogRuntime, cell: PluginCatalogCell): void {
  runtime.catalogCells.add(cell);
}

function unregisterPluginCatalogCellForRuntime(runtime: CatalogRuntime, cell: PluginCatalogCell): void {
  runtime.catalogCells.delete(cell);
}

function clearPluginCatalogCellsForRuntime(runtime: CatalogRuntime): void {
  runtime.activeGeneration?.discard();
  runtime.catalogCells.clear();

  runtime.activeGeneration = undefined;
}

export function createPluginCatalogSource(
  name: string,
  revision: string,
  baseUrl: string,
  i18n: PluginManifestI18n | undefined,
): PluginCatalogSource | undefined {
  if (i18n === undefined) {
    return undefined;
  }

  return {name, revision, baseUrl, defaultLocale: i18n.defaultLocale, locales: i18n.locales};
}

async function loadInitialPluginCatalogForRuntime(
  runtime: CatalogRuntime,
  cell: PluginCatalogCell,
  activeLocale: string,
  timeoutMs = CATALOG_TIMEOUT_MS,
): Promise<void> {
  // A locale switch that commits this cell while the load is in flight wins;
  // one that is abandoned, or did not enroll the cell, must not cost it its catalog.
  const before = untrack(() => cell.readCurrentState());
  const state = await loadState(runtime, cell.source, activeLocale, runtime.now() + timeoutMs);

  if (cell.readCurrentState() !== before) {
    return;
  }

  cell.commit(state);
}

class Generation implements CatalogGeneration {
  private readonly runtime: CatalogRuntime;
  public readonly token: number;
  public readonly targetLocale: string;
  public readonly deadline: number;
  public readonly promise: Promise<void>;
  private pending = 0;
  private initialEnrollmentDone = false;
  private settled = false;
  private cells = new Map<PluginCatalogCell, Promise<PluginCatalogState>>();
  private resolvedStates = new Map<PluginCatalogCell, PluginCatalogState>();
  private resolvePromise!: () => void;

  constructor(runtime: CatalogRuntime, targetLocale: string) {
    this.runtime = runtime;
    this.token = ++runtime.nextGenerationToken;
    this.targetLocale = targetLocale;
    this.deadline = runtime.now() + CATALOG_TIMEOUT_MS;
    this.promise = new Promise((resolve) => {
      this.resolvePromise = resolve;
    });

    runtime.setTimeout(() => this.settle(), CATALOG_TIMEOUT_MS);
  }

  public add(cell: PluginCatalogCell): void {
    if (this.settled || this.runtime.now() >= this.deadline || this.cells.has(cell)) {
      return;
    }

    this.pending += 1;

    const statePromise = loadState(this.runtime, cell.source, this.targetLocale, this.deadline)
      .catch(() => emptyState(cell.source, this.targetLocale));

    this.cells.set(cell, statePromise);
    void statePromise.then((state) => {
      this.resolvedStates.set(cell, state);
    }).finally(() => {
      this.pending -= 1;

      this.settle();
    });
  }

  public closeEnrollment(): void {
    this.initialEnrollmentDone = true;

    this.settle();
  }

  public discard(): void {
    if (this.settled) {
      return;
    }

    this.settled = true;

    this.resolvePromise();
  }

  private settle(): void {
    if (this.settled || !this.initialEnrollmentDone || this.pending > 0) {
      return;
    }

    this.runtime.queueMicrotask(() => {
      if (this.settled || !this.initialEnrollmentDone || this.pending > 0) {
        return;
      }

      this.settled = true;

      this.resolvePromise();
    });
  }

  public commit(beforeNotify: () => void): void {
    if (this.runtime.activeGeneration !== this) {
      return;
    }

    for (const [cell, state] of this.resolvedStates) {
      cell.commit(state, false);
    }

    beforeNotify();

    for (const cell of this.resolvedStates.keys()) {
      const state = this.resolvedStates.get(cell);

      if (this.runtime.activeGeneration === this && state !== undefined) {
        cell.commit(state);
      }
    }

    this.runtime.activeGeneration = undefined;
    this.runtime.lastCommittedGenerationToken = this.token;

    this.loadCellsThatMissedGeneration();
  }

  /**
   * A cell created after the generation settled or passed its deadline was refused, so it still shows the previous
   * locale. It loads the committed one now, unless a newer generation has committed since.
   */
  private loadCellsThatMissedGeneration(): void {
    for (const cell of this.runtime.catalogCells) {
      if (this.resolvedStates.has(cell) || untrack(() => cell.readCurrentState().hostLocale) === this.targetLocale) {
        continue;
      }

      void loadState(this.runtime, cell.source, this.targetLocale, this.runtime.now() + CATALOG_TIMEOUT_MS)
        .then((state) => {
          if (this.runtime.lastCommittedGenerationToken === this.token && this.runtime.catalogCells.has(cell)) {
            cell.commit(state);
          }
        });
    }
  }
}

function preparePluginCatalogGenerationForRuntime(runtime: CatalogRuntime, targetLocale: string): CatalogGeneration {
  if (runtime.activeGeneration !== undefined) {
    throw new Error('A plugin catalog generation is already pending');
  }

  const generation = new Generation(runtime, targetLocale);

  runtime.activeGeneration = generation;

  for (const cell of runtime.catalogCells) {
    generation.add(cell);
  }

  generation.closeEnrollment();

  return generation;
}

function commitPluginCatalogGenerationForRuntime(
  generation: CatalogGeneration,
  beforeNotify: () => void,
): void {
  generation.commit(beforeNotify);
}

function discardPluginCatalogGenerationForRuntime(runtime: CatalogRuntime, generation: CatalogGeneration): void {
  generation.discard();

  if (runtime.activeGeneration === generation) {
    runtime.activeGeneration = undefined;
  }
}

function getActivePluginCatalogGenerationForRuntime(runtime: CatalogRuntime): CatalogGeneration | undefined {
  return runtime.activeGeneration;
}

export function formatPluginTranslation(
  cell: PluginCatalogCell | undefined,
  key: string,
  values: Record<string, unknown> | undefined,
  locale: string,
): string {
  const state = cell?.readCurrentState();
  const message = state?.primaryCatalog?.[key] ?? state?.defaultCatalog?.[key] ?? key;

  return formatMessage(message, values, locale);
}

/** Uses manifest text until its reserved catalog message is available. */
export function formatPluginManifestText(
  cell: PluginCatalogCell | undefined,
  key: 'manifest.label' | 'manifest.description' | 'manifest.removalNote',
  fallback: string | undefined,
  locale: string,
): string {
  const state = cell?.readCurrentState();
  const message = state?.primaryCatalog?.[key] ?? state?.defaultCatalog?.[key];

  if (message === undefined) {
    return fallback ?? '';
  }

  return formatMessage(message, undefined, locale);
}

export interface PluginManifestPresentation {
  readonly label: string;
  readonly description?: string;
  readonly removalNote?: string;
}

/** Resolves manifest label, description and removal note from the catalog, falling back to manifest text. */
export function getPluginManifestPresentation(
  entry: Pick<PluginListEntry, 'label' | 'description' | 'removalNote'>,
  cell: PluginCatalogCell | undefined,
  locale: string,
): PluginManifestPresentation {
  const label = formatPluginManifestText(cell, 'manifest.label', entry.label, locale);
  const description = formatPluginManifestText(cell, 'manifest.description', entry.description, locale);
  const removalNote = formatPluginManifestText(cell, 'manifest.removalNote', entry.removalNote, locale).trim();

  return {
    label,
    ...(description === '' ? {} : {description}),
    ...(removalNote === '' ? {} : {removalNote}),
  };
}

/**
 * Resolves manifest label, description and removal note from the translated names the management list carries, with
 * no catalog request: the locale resolves as for a catalog cell (exact, language, default), and each field falls back
 * to the default locale's name and then to the manifest text, as a cell's primary and default catalogs do.
 */
export function getPluginListPresentation(
  entry: Pick<PluginListEntry, 'label' | 'description' | 'removalNote' | 'i18n' | 'names'>,
  locale: string,
): PluginManifestPresentation {
  const {i18n, names} = entry;
  const primary = i18n === undefined ? undefined : names?.[resolveCatalogLocale(i18n, locale)];
  const fallback = i18n === undefined ? undefined : names?.[i18n.defaultLocale];
  const text = (field: 'label' | 'description' | 'removalNote'): string => {
    const message = primary?.[field] ?? fallback?.[field];

    return message === undefined ? entry[field] ?? '' : formatMessage(message, undefined, locale);
  };
  const description = text('description');
  const removalNote = text('removalNote').trim();

  return {
    label: text('label'),
    ...(description === '' ? {} : {description}),
    ...(removalNote === '' ? {} : {removalNote}),
  };
}

export function createPluginI18n(
  cell: PluginCatalogCell | undefined,
  getHostLocale: () => string,
  subscribeHostLocale: (callback: (locale: string) => void) => () => void,
  lifetime: PluginLifetime,
): PluginI18n {
  const listen = cell === undefined
    ? subscribeHostLocale
    : (callback: (locale: string) => void): () => void => cell.subscribe(() => callback(getHostLocale()));
  const facade: PluginI18n = {
    get locale(): string {
      return getHostLocale();
    },
    direction: 'ltr',
    t: (key, values) => formatPluginTranslation(cell, key, values, getHostLocale()),
    formatNumber: (value, options) => formatNumberForLocale(getHostLocale(), value, options),
    formatDate: (value, options) =>
      new Intl.DateTimeFormat(normalizeFormatterLocale(getHostLocale()), options).format(value),
    formatDuration: (seconds, options) => formatDurationForLocale(getHostLocale(), seconds, options),
    formatBytes: (bytes) => formatBytesForLocale(getHostLocale(), bytes),
    formatSpeed: (bitsPerSecond) => formatSpeedForLocale(getHostLocale(), bitsPerSecond),
    locale$: hostValue$(getHostLocale, listen, lifetime),
  };

  return Object.freeze(facade);
}

export interface PluginCatalogService {
  createPluginCatalogCell(source: PluginCatalogSource, locale: string): PluginCatalogCell;
  registerPluginCatalogCell(cell: PluginCatalogCell): void;
  unregisterPluginCatalogCell(cell: PluginCatalogCell): void;
  clearPluginCatalogCells(): void;
  loadInitialPluginCatalog(cell: PluginCatalogCell, activeLocale: string, timeoutMs?: number): Promise<void>;
  preparePluginCatalogGeneration(targetLocale: string): CatalogGeneration;
  commitPluginCatalogGeneration(generation: CatalogGeneration, beforeNotify: () => void): void;
  discardPluginCatalogGeneration(generation: CatalogGeneration): void;
  getActivePluginCatalogGeneration(): CatalogGeneration | undefined;
}

export function createPluginCatalogService(deps: PluginCatalogDeps = {}): PluginCatalogService {
  const runtime = createRuntime(deps);

  return {
    createPluginCatalogCell: (source, locale) => createPluginCatalogCellForRuntime(runtime, source, locale),
    registerPluginCatalogCell: (cell) => registerPluginCatalogCellForRuntime(runtime, cell),
    unregisterPluginCatalogCell: (cell) => unregisterPluginCatalogCellForRuntime(runtime, cell),
    clearPluginCatalogCells: () => clearPluginCatalogCellsForRuntime(runtime),
    loadInitialPluginCatalog: (cell, activeLocale, timeoutMs) =>
      loadInitialPluginCatalogForRuntime(runtime, cell, activeLocale, timeoutMs),
    preparePluginCatalogGeneration: (targetLocale) => preparePluginCatalogGenerationForRuntime(runtime, targetLocale),
    commitPluginCatalogGeneration: (generation, beforeNotify) =>
      commitPluginCatalogGenerationForRuntime(generation, beforeNotify),
    discardPluginCatalogGeneration: (generation) => discardPluginCatalogGenerationForRuntime(runtime, generation),
    getActivePluginCatalogGeneration: () => getActivePluginCatalogGenerationForRuntime(runtime),
  };
}

/** Production catalog runtime; isolated consumers construct one with createPluginCatalogService. */

export const PLUGIN_CATALOG_TIMEOUT_MS = CATALOG_TIMEOUT_MS;
