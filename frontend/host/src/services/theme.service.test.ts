// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type ThemeService, createThemeService} from './theme.service.js';

const STORAGE_KEY = 'mndw:theme';

interface FakeMedia {
  matchMedia: (query: string) => MediaQueryList;
  queries: string[];
  setDark: (dark: boolean) => void;
}

function createFakeMedia(initialDark: boolean): FakeMedia {
  let dark = initialDark;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const queries: string[] = [];

  const list = {
    get matches(): boolean {
      return dark;
    },
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void): void => {
      listeners.delete(listener);
    },
  } as unknown as MediaQueryList;

  return {
    matchMedia: (query) => {
      queries.push(query);

      return list;
    },
    queries,
    setDark: (value) => {
      dark = value;

      for (const listener of [...listeners]) {
        listener({matches: dark} as MediaQueryListEvent);
      }
    },
  };
}

// System is the default, so choosing it is a change only after another choice.
function chooseSystem(service: ThemeService): void {
  service.setThemePreference('light');
  service.setThemePreference('system');
}

function datasetTheme(): string | undefined {
  return document.documentElement.dataset.theme;
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('theme service', () => {
  it('defaults to System when nothing is stored, so the page follows prefers-color-scheme', () => {
    const darkOs = createThemeService({matchMedia: createFakeMedia(true).matchMedia});
    const lightOs = createThemeService({matchMedia: createFakeMedia(false).matchMedia});

    expect(darkOs.initTheme()).toBe('dark');
    expect(darkOs.getThemePreference()).toBe('system');
    expect(datasetTheme()).toBe('dark');

    expect(lightOs.initTheme()).toBe('light');
    expect(lightOs.getThemePreference()).toBe('system');
    expect(datasetTheme()).toBe('light');
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('starts as System, resolved to dark, before the first initTheme', () => {
    const service = createThemeService({matchMedia: createFakeMedia(false).matchMedia});

    expect(service.getThemePreference()).toBe('system');
    expect(service.getTheme()).toBe('dark');
  });

  it('falls back to dark when nothing is stored and the page has no matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);

    const service = createThemeService({document});

    expect(service.initTheme()).toBe('dark');
    expect(service.getThemePreference()).toBe('system');
    expect(datasetTheme()).toBe('dark');
  });

  it('applies the OS color scheme to the page while System is chosen', () => {
    const dark = createThemeService({matchMedia: createFakeMedia(true).matchMedia});
    const light = createThemeService({matchMedia: createFakeMedia(false).matchMedia});

    chooseSystem(dark);
    expect(datasetTheme()).toBe('dark');

    chooseSystem(light);
    expect(datasetTheme()).toBe('light');
    expect(light.getTheme()).toBe('light');
    expect(light.getThemePreference()).toBe('system');
  });

  it('asks the prefers-color-scheme dark query', () => {
    const media = createFakeMedia(true);

    chooseSystem(createThemeService({matchMedia: media.matchMedia}));
    expect(media.queries).toContain('(prefers-color-scheme: dark)');
  });

  it('re-applies the theme when the OS scheme changes while the page is open', () => {
    const media = createFakeMedia(true);
    const service = createThemeService({matchMedia: media.matchMedia});
    const seen: string[] = [];

    service.initTheme();
    service.subscribeTheme((theme) => seen.push(theme));

    media.setDark(false);
    expect(datasetTheme()).toBe('light');
    expect(service.getTheme()).toBe('light');
    expect(seen).toEqual(['light']);

    media.setDark(true);
    expect(datasetTheme()).toBe('dark');
    expect(seen).toEqual(['light', 'dark']);
  });

  it('ignores OS scheme changes while light or dark is chosen', () => {
    const media = createFakeMedia(true);
    const service = createThemeService({matchMedia: media.matchMedia});
    const seen: string[] = [];

    service.initTheme();
    service.setThemePreference('dark');
    service.subscribeTheme((theme) => seen.push(theme));

    media.setDark(false);
    expect(datasetTheme()).toBe('dark');
    expect(seen).toEqual([]);

    service.setThemePreference('light');

    seen.length = 0;

    media.setDark(true);
    expect(datasetTheme()).toBe('light');
    expect(seen).toEqual([]);
  });

  it('gives plugins and the host only the resolved light or dark value', () => {
    const media = createFakeMedia(false);
    const service = createThemeService({matchMedia: media.matchMedia});
    const seen: string[] = [];

    service.subscribeTheme((theme) => seen.push(theme));
    service.initTheme();
    service.setThemePreference('dark');
    service.setThemePreference('system');
    media.setDark(true);

    expect(seen).toEqual(['light', 'dark', 'light', 'dark']);
    expect(service.getTheme()).toBe('dark');
  });

  it('does not notify theme listeners when the choice changes but the resolved theme does not', () => {
    const service = createThemeService({matchMedia: createFakeMedia(true).matchMedia});
    const themes: string[] = [];
    const preferences: string[] = [];

    service.initTheme();
    service.subscribeTheme((theme) => themes.push(theme));
    service.subscribeThemePreference((preference) => preferences.push(preference));
    service.setThemePreference('dark');

    expect(themes).toEqual([]);
    expect(preferences).toEqual(['dark']);
  });

  it('keeps the stored choice across a reload, including System', () => {
    const media = createFakeMedia(false);
    const first = createThemeService({matchMedia: media.matchMedia});

    chooseSystem(first);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('system');

    const second = createThemeService({matchMedia: media.matchMedia});

    expect(second.initTheme()).toBe('light');
    expect(second.getThemePreference()).toBe('system');
    expect(datasetTheme()).toBe('light');

    second.setThemePreference('light');
    expect(createThemeService({matchMedia: media.matchMedia}).initTheme()).toBe('light');
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light');
  });

  it('keeps honoring a stored light or dark choice from before System existed', () => {
    localStorage.setItem(STORAGE_KEY, 'light');

    const service = createThemeService({matchMedia: createFakeMedia(true).matchMedia});

    expect(service.initTheme()).toBe('light');
    expect(service.getThemePreference()).toBe('light');
  });

  it('treats an unknown stored value as the default, System', () => {
    localStorage.setItem(STORAGE_KEY, 'auto');

    const service = createThemeService({matchMedia: createFakeMedia(false).matchMedia});

    expect(service.initTheme()).toBe('light');
    expect(service.getThemePreference()).toBe('system');
  });

  it('treats unreadable storage as nothing stored, so the default System applies', () => {
    const storage = {
      getItem: (): string | null => {
        throw new Error('storage blocked');
      },
      setItem: (): void => undefined,
    };
    const service = createThemeService({storage, matchMedia: createFakeMedia(false).matchMedia});

    expect(service.initTheme()).toBe('light');
    expect(service.getThemePreference()).toBe('system');
  });

  it('cycles system, light, dark and back from the System default, persisting each step', () => {
    const service = createThemeService({matchMedia: createFakeMedia(true).matchMedia});
    const steps: string[] = [];

    service.initTheme();

    for (let index = 0; index < 4; index += 1) {
      service.cycleThemePreference();
      steps.push(service.getThemePreference());
    }

    expect(steps).toEqual(['light', 'dark', 'system', 'light']);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light');
  });

  it('resolves a chosen System to dark when the page has no matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);

    const service = createThemeService({document});

    chooseSystem(service);
    expect(service.getTheme()).toBe('dark');
  });

  it('reads matchMedia from the document window when none is injected', () => {
    const media = createFakeMedia(false);

    vi.stubGlobal('matchMedia', media.matchMedia);

    const service = createThemeService({document});

    expect(service.initTheme()).toBe('light');
  });

  it('starts the cycle with the theme that flips a light page, then returns to the OS theme, then System', () => {
    const service = createThemeService({matchMedia: createFakeMedia(false).matchMedia});
    const steps: Array<[string, string | undefined]> = [];

    service.initTheme();
    expect(datasetTheme()).toBe('light');

    for (let index = 0; index < 4; index += 1) {
      service.cycleThemePreference();
      steps.push([service.getThemePreference(), datasetTheme()]);
    }

    expect(steps).toEqual([['dark', 'dark'], ['light', 'light'], ['system', 'light'], ['dark', 'dark']]);
  });

  it('starts the cycle with the theme that flips a dark page, then returns to the OS theme, then System', () => {
    const service = createThemeService({matchMedia: createFakeMedia(true).matchMedia});
    const steps: Array<[string, string | undefined]> = [];

    service.initTheme();
    expect(datasetTheme()).toBe('dark');

    for (let index = 0; index < 4; index += 1) {
      service.cycleThemePreference();
      steps.push([service.getThemePreference(), datasetTheme()]);
    }

    expect(steps).toEqual([['light', 'light'], ['dark', 'dark'], ['system', 'dark'], ['light', 'light']]);
  });

  it('names the next step before it is taken, so a title can match the click', () => {
    const service = createThemeService({matchMedia: createFakeMedia(false).matchMedia});
    const named: string[] = [];

    service.initTheme();

    for (let index = 0; index < 3; index += 1) {
      named.push(service.getNextThemePreference());
      service.cycleThemePreference();
    }

    expect(named).toEqual(['dark', 'light', 'system']);
  });

  it('cycles through light and dark first when the page has no matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);

    const service = createThemeService({document});
    const steps: string[] = [];

    service.initTheme();

    for (let index = 0; index < 3; index += 1) {
      service.cycleThemePreference();
      steps.push(service.getThemePreference());
    }

    expect(steps).toEqual(['light', 'dark', 'system']);
  });

  it('tells subscribers when the next step changes, by a choice or by an OS change', () => {
    const media = createFakeMedia(false);
    const service = createThemeService({matchMedia: media.matchMedia});
    const seen: string[] = [];

    service.initTheme();
    service.subscribeNextThemePreference((next) => seen.push(next));

    service.setThemePreference('dark');
    media.setDark(true);
    service.setThemePreference('system');

    expect(seen).toEqual(['light', 'system', 'light']);
  });

  it('stops telling an unsubscribed listener about the next step', () => {
    const service = createThemeService({matchMedia: createFakeMedia(false).matchMedia});
    const seen: string[] = [];
    const unsubscribe = service.subscribeNextThemePreference((next) => seen.push(next));

    unsubscribe();
    service.setThemePreference('dark');

    expect(seen).toEqual([]);
  });
});
