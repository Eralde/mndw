import {SvelteMap} from 'svelte/reactivity';
import {PLUGIN_SOURCE_PATHS} from '../constants.js';
import {iconMaskImage} from '../layout/menu/menu-icon-library.js';
import {SVG_ICON_MAX_BYTES, checkSvgIcon} from '../layout/menu/svg-icon-check.js';
import {pristineFetch} from '../services/pristine-fetch.js';
import {appState, onResetToLogin} from '../state/app.svelte.js';
import type {PluginListEntry} from './plugin-types.js';
import {getPluginListSnapshot} from './plugin-load-state.svelte.js';
import {assetRevision} from './plugin-stylesheets.js';

/** What the host needs of a plugin to find its icon file; a list entry has all of it. */
export interface PluginIconSource {
  name: string;
  icon?: string | undefined;
  source: string;
  version: string;
  installedAt?: string | undefined;
  catalogBaseUrl?: string | undefined;
}

/** `loading` holds the slot empty; `failed` is final for the revision: the glyph of a plugin without an icon shows. */
export type PluginIconState = {status: 'loading'} | {status: 'ready'; mask: string} | {status: 'failed'};

/**
 * Where the file of the icon is, with the revision of the plugin in the query, so an update asks again and anything
 * else is served from cache. The base is the one of the catalogs: the plugin's folder, or the dev server's root.
 */
export const pluginIconUrl = (plugin: PluginIconSource): string | undefined => {
  if (plugin.icon === undefined) {
    return undefined;
  }

  const folder = plugin.source === 'builtin' ? PLUGIN_SOURCE_PATHS.builtin : PLUGIN_SOURCE_PATHS.user;
  const base = (plugin.catalogBaseUrl ?? `${folder}${plugin.name}`).replace(/\/$/, '');

  // Every segment is encoded: a file may be named `%2e%2e`, `a?b.svg` or `a#b.svg`, which a browser would otherwise read
  // as a step up, a query or a fragment, and ask for another file, or a file outside the folder of the plugin.
  const segments = plugin.icon.split('/').map((segment) => encodeURIComponent(segment));
  const path = segments.join('/');

  return `${base}/${path}?v=${encodeURIComponent(assetRevision(plugin))}`;
};

/**
 * Where the icon of a loaded plugin is. The plugin list is the newer of the two after an update: `syncPlugins` keeps the
 * old registry entry until a reload and only updates the list. A developer session is the other way round: a hot reload
 * replaces the registry entry and leaves the list as it was, and only that session's entries have a `catalogBaseUrl`.
 * Both the menu rows and the add-widget dialog take their source here, so they ask for the same file.
 */
export const pluginIconSource = (loaded: PluginListEntry): PluginIconSource => {
  const listed = getPluginListSnapshot()?.find((entry) => entry.name === loaded.name);

  return listed === undefined || loaded.catalogBaseUrl !== undefined ? loaded : listed;
};

/** A file that has not come after this long is given up: a stalled answer must not hold a connection of the device. */
const ICON_TIMEOUT_MS = 15_000;

export interface PluginIconCacheDeps {
  fetch: typeof fetch;
  isAuthenticated: () => boolean;
  warn: (message: string) => void;
}

/** The bytes of a response, or `undefined` as soon as they pass the size of an icon: the rest is never read. */
const readBounded = async (response: Response): Promise<Uint8Array | undefined> => {
  const reader = response.body?.getReader();

  if (reader === undefined) {
    const bytes = new Uint8Array(await response.arrayBuffer());

    return bytes.length > SVG_ICON_MAX_BYTES ? undefined : bytes;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const {done, value} = await reader.read();

    if (done) {
      break;
    }

    total += value.length;

    if (total > SVG_ICON_MAX_BYTES) {
      await reader.cancel();

      return undefined;
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);

    offset += chunk.length;
  }

  return bytes;
};

/**
 * The icons of the plugins, by file address. An icon is asked for once for each revision of its plugin: a refused or
 * missing file is remembered as failed, and a new revision has a new address, which is asked for as well. An old
 * revision stays until logout, because two rows may show two revisions at once (about 11 KB at most each). Nothing is
 * asked for before login. The bytes go through the host's SVG check, and only the mask made from them is kept.
 */
export class PluginIconCache {
  private readonly states = new SvelteMap<string, PluginIconState>();
  /** Bumped by `clear`: an answer that belongs to an earlier session is dropped. */
  private session = 0;

  constructor(private readonly deps: PluginIconCacheDeps) {}

  /** Reactive: what is known of the file at `url`; `undefined` until it has been asked for. */
  public state(url: string): PluginIconState | undefined {
    return this.states.get(url);
  }

  public request(name: string, url: string): void {
    if (!this.deps.isAuthenticated() || this.states.has(url)) {
      return;
    }

    this.states.set(url, {status: 'loading'});

    void this.load(name, url, this.session);
  }

  public clear(): void {
    this.session += 1;

    this.states.clear();
  }

  private async load(name: string, url: string, session: number): Promise<void> {
    let outcome: PluginIconState;

    try {
      outcome = await this.fetchMask(url);
    } catch (error) {
      this.deps.warn(
        `[mndw] Icon of plugin "${name}" is not drawn: ${error instanceof Error ? error.message : 'failed'}`,
      );

      outcome = {status: 'failed'};
    }

    // The session ended while the file came (the address may be asked for again since): this answer is out of date.
    if (session === this.session && this.states.get(url)?.status === 'loading') {
      this.states.set(url, outcome);
    }
  }

  private async fetchMask(url: string): Promise<PluginIconState> {
    // No redirect is followed: the file is in the plugin's folder, so another place is not the icon.
    const response = await this.deps.fetch(
      url,
      {
        credentials: 'same-origin',
        redirect: 'error',
        signal: AbortSignal.timeout(ICON_TIMEOUT_MS),
      },
    );

    if (!response.ok) {
      throw new Error(`the file answered ${response.status}`);
    }

    const bytes = await readBounded(response);

    if (bytes === undefined) {
      throw new Error('the file is larger than 8192 bytes');
    }

    const check = checkSvgIcon(bytes);

    if (!check.accepted) {
      throw new Error(`the file is refused (${check.reason})`);
    }

    // The check passed, so the bytes are UTF-8.
    const svg = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);

    return {status: 'ready', mask: iconMaskImage(svg)};
  }
}

/** The cache of the running host; a return to login empties it. */
export const pluginIcons = new PluginIconCache({
  fetch: pristineFetch,
  isAuthenticated: () => appState.authenticated,
  warn: (message) => console.warn(message),
});

onResetToLogin(() => pluginIcons.clear());
