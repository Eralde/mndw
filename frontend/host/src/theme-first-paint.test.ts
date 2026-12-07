import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {describe, expect, it} from 'vitest';
import {STORAGE_PREFIX} from './constants.js';
import {createThemeService} from './services/theme.service.js';

const THEME_STORAGE_KEY = `${STORAGE_PREFIX}:theme`;
const DARK_QUERY = '(prefers-color-scheme: dark)';

interface InlineScript {
  code: string;
  index: number;
}

type OsScheme = 'light' | 'dark' | 'none';

interface ScriptCase {
  label: string;
  stored: string | null;
  os: OsScheme;
  storageThrows: boolean;
  expected: 'light' | 'dark';
}

function readHostHtml(): string {
  return readFileSync(new URL('../index.html', import.meta.url), 'utf8');
}

function findFirstPaintScript(html: string): InlineScript {
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => {
      const attributes = match[1] ?? '';
      const isModule = /\btype\s*=\s*["']?module\b/i.test(attributes);
      const hasSource = /\bsrc\s*=/i.test(attributes);

      return !isModule && !hasSource && (match[2] ?? '').trim() !== '';
    });

  expect(scripts).toHaveLength(1);

  return {code: scripts[0][2], index: scripts[0].index};
}

function expectedTheme(stored: string | null, os: OsScheme): 'light' | 'dark' {
  if (stored === 'light' || stored === 'dark') {
    return stored;
  }

  return os === 'light' ? 'light' : 'dark';
}

function runFirstPaintScript(options: {
  code: string;
  stored: string | null;
  os: OsScheme;
  storageThrows: boolean;
}): string | undefined {
  const dataset: Record<string, string | undefined> = {};
  const documentStub = {documentElement: {dataset}};
  const storage = {
    getItem: (key: string): string | null => {
      if (options.storageThrows) {
        throw new Error('storage is blocked');
      }

      return key === THEME_STORAGE_KEY ? options.stored : null;
    },
  };
  const matchMedia = options.os === 'none'
    ? undefined
    : (query: string) => ({matches: query === DARK_QUERY && options.os === 'dark'});

  // Evaluate the inline script the way the browser runs it in the head: classic script scope, no imports.
  runInNewContext(options.code, {localStorage: storage, matchMedia, document: documentStub}, {timeout: 1000});

  return dataset.theme;
}

const osSchemes: OsScheme[] = ['light', 'dark', 'none'];
const storedValues = ['light', 'dark', 'system', null, 'garbage'];

const storedCases: ScriptCase[] = storedValues.flatMap((stored) =>
  osSchemes.map((os) => ({
    label: `stored ${stored ?? 'nothing'} on a ${os} OS`,
    stored,
    os,
    storageThrows: false,
    expected: expectedTheme(stored, os),
  }))
);

const unreadableStorageCases: ScriptCase[] = osSchemes.map((os) => ({
  label: `unreadable storage on a ${os} OS`,
  stored: null,
  os,
  storageThrows: true,
  expected: 'dark',
}));

describe('first-paint theme script', () => {
  it.each([...storedCases, ...unreadableStorageCases])('$label', ({label: _label, expected, ...options}) => {
    const {code} = findFirstPaintScript(readHostHtml());

    expect(runFirstPaintScript({code, ...options})).toBe(expected);
  });

  it('places the script in the head, before the module script', () => {
    const html = readHostHtml();
    const {index} = findFirstPaintScript(html);
    const headEnd = html.indexOf('</head>');
    const moduleScript = html.search(/<script\b[^>]*\btype\s*=\s*["']?module\b/i);

    expect(index).toBeLessThan(headEnd);
    expect(headEnd).toBeGreaterThan(-1);
    expect(moduleScript).toBeGreaterThan(headEnd);
  });

  it('reads the same theme key as the theme service', () => {
    const {code: script} = findFirstPaintScript(readHostHtml());
    const keyMatch = /localStorage\.getItem\(\s*(['"])([^'"]+)\1\s*\)/.exec(script);
    const requestedKeys: string[] = [];
    const service = createThemeService({
      document: {documentElement: {dataset: {}}} as unknown as Document,
      matchMedia: () => ({matches: false, addEventListener: () => {}}) as unknown as MediaQueryList,
      storage: {
        getItem: (key) => {
          requestedKeys.push(key);

          return null;
        },
        setItem: () => {},
      },
    });

    service.initTheme();

    expect(keyMatch).not.toBeNull();
    expect(keyMatch?.[2]).toBe(THEME_STORAGE_KEY);
    expect(requestedKeys[0]).toBe(keyMatch?.[2]);
  });
});
