import type {MndwThemeName} from '@mndw/sdk';
import {STORAGE_PREFIX} from '../constants.js';

const THEME_STORAGE_KEY = `${STORAGE_PREFIX}:theme`;
// Owner decision 2026-12-04: with nothing stored the host follows the OS. FALLBACK_THEME is what System
// resolves to when the page cannot answer prefers-color-scheme (no matchMedia).
const DEFAULT_PREFERENCE: ThemePreference = 'system';
const FALLBACK_THEME: MndwThemeName = 'dark';

type ThemeListener = (theme: MndwThemeName) => void;

export type ThemePreference = MndwThemeName | 'system';

type PreferenceListener = (preference: ThemePreference) => void;

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

export interface ThemeService {
  initTheme(): MndwThemeName;
  /** The applied theme, never `system`: plugins and host styling only ever see light or dark. */
  getTheme(): MndwThemeName;
  getThemePreference(): ThemePreference;
  setThemePreference(preference: ThemePreference): void;
  /** Explicit light or dark; stops following the OS. */
  setTheme(theme: MndwThemeName): void;
  /**
   * The choice a header click moves to. From System it is the theme opposite to the OS, so the first click always
   * changes the page; then the OS theme, then System again (the only step with no visible change).
   */
  getNextThemePreference(): ThemePreference;
  cycleThemePreference(): void;
  /** Fires on resolved-theme changes only. */
  subscribeTheme(callback: ThemeListener): () => void;
  /** Fires on every change of the stored choice, including `system`. */
  subscribeThemePreference(callback: PreferenceListener): () => void;
  /** Fires when the next step changes: after a new choice and when the OS scheme changes. */
  subscribeNextThemePreference(callback: PreferenceListener): () => void;
}

export interface ThemeServiceDeps {
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
  document?: Document;
  matchMedia?: (query: string) => MediaQueryList;
}

export function createThemeService(deps: ThemeServiceDeps = {}): ThemeService {
  const hostDocument = deps.document ?? globalThis.document;
  let preference: ThemePreference = DEFAULT_PREFERENCE;
  let current: MndwThemeName = FALLBACK_THEME;
  let schemeQuery: MediaQueryList | undefined;
  const listeners = new Set<ThemeListener>();
  const preferenceListeners = new Set<PreferenceListener>();
  const nextListeners = new Set<PreferenceListener>();

  function readStored(): ThemePreference {
    try {
      const value = (deps.storage ?? globalThis.localStorage).getItem(THEME_STORAGE_KEY);

      return value === 'light' || value === 'dark' || value === 'system' ? value : DEFAULT_PREFERENCE;
    } catch {
      return DEFAULT_PREFERENCE;
    }
  }

  function getSchemeQuery(): MediaQueryList | undefined {
    if (schemeQuery === undefined) {
      const matchMedia = deps.matchMedia ?? hostDocument.defaultView?.matchMedia?.bind(hostDocument.defaultView);

      schemeQuery = matchMedia?.(DARK_SCHEME_QUERY);
    }

    return schemeQuery;
  }

  function resolve(choice: ThemePreference): MndwThemeName {
    if (choice !== 'system') {
      return choice;
    }

    const query = getSchemeQuery();

    if (query === undefined) {
      return FALLBACK_THEME;
    }

    return query.matches ? 'dark' : 'light';
  }

  function applyDataset(theme: MndwThemeName): void {
    hostDocument.documentElement.dataset.theme = theme;
  }

  function notify(theme: MndwThemeName): void {
    for (const listener of listeners) {
      listener(theme);
    }
  }

  function applyResolved(): void {
    const next = resolve(preference);
    const changed = next !== current;

    current = next;

    applyDataset(next);

    if (changed) {
      notify(next);
    }
  }

  function getNextThemePreference(): ThemePreference {
    const os = resolve('system');

    if (preference === 'system') {
      return os === 'dark' ? 'light' : 'dark';
    }

    return preference === os ? 'system' : os;
  }

  function notifyNext(): void {
    const next = getNextThemePreference();

    for (const listener of nextListeners) {
      listener(next);
    }
  }

  function handleSchemeChange(): void {
    applyResolved();
    notifyNext();
  }

  function initTheme(): MndwThemeName {
    preference = readStored();
    current = resolve(preference);

    applyDataset(current);
    notify(current);
    getSchemeQuery()?.addEventListener('change', handleSchemeChange);

    return current;
  }

  function getTheme(): MndwThemeName {
    return current;
  }

  function getThemePreference(): ThemePreference {
    return preference;
  }

  function setThemePreference(next: ThemePreference): void {
    if (next === preference) {
      return;
    }

    preference = next;

    try {
      (deps.storage ?? globalThis.localStorage).setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Persistence is best-effort; the in-memory theme still applies.
    }

    applyResolved();

    for (const listener of preferenceListeners) {
      listener(next);
    }

    notifyNext();
  }

  function setTheme(theme: MndwThemeName): void {
    setThemePreference(theme);
  }

  function cycleThemePreference(): void {
    setThemePreference(getNextThemePreference());
  }

  function subscribeTheme(callback: ThemeListener): () => void {
    listeners.add(callback);

    return () => {
      listeners.delete(callback);
    };
  }

  function subscribeThemePreference(callback: PreferenceListener): () => void {
    preferenceListeners.add(callback);

    return () => {
      preferenceListeners.delete(callback);
    };
  }

  function subscribeNextThemePreference(callback: PreferenceListener): () => void {
    nextListeners.add(callback);

    return () => {
      nextListeners.delete(callback);
    };
  }

  return Object.freeze({
    initTheme,
    getTheme,
    getThemePreference,
    setThemePreference,
    setTheme,
    getNextThemePreference,
    cycleThemePreference,
    subscribeTheme,
    subscribeThemePreference,
    subscribeNextThemePreference,
  });
}
