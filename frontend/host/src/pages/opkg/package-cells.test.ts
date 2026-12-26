// @vitest-environment happy-dom
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PackageEntry} from '../../services/opkg-client.js';
import {appState} from '../../state/app.svelte.js';
import {hintOf, isHiddenFromAssistiveTech} from '../../testing/tooltip-hint.js';
import PackageNameCell from './PackageNameCell.svelte';
import PackageStatusCell from './PackageStatusCell.svelte';
import PackageVersionCell from './PackageVersionCell.svelte';

let host: HTMLElement;

beforeEach(() => {
  appState.locale = 'en';
  host = document.createElement('div');

  document.body.appendChild(host);
});

afterEach(() => {
  host.remove();
  vi.restoreAllMocks();
});

// happy-dom has no layout, so a cut-off text is faked by a content wider than its box.
function cutOffTexts(): void {
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(200);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(100);
}

describe('package cells', () => {
  it('shows the package description below its name', async () => {
    const row = {name: 'x', version: '1', description: 'A full package description',
      status: 'installed'} satisfies PackageEntry;
    const app = mount(PackageNameCell, {target: host, props: {row, value: row.name, colId: 'name'}});

    flushSync();
    expect(host.querySelector('.package-description')?.textContent).toBe('A full package description');
    await unmount(app);
  });

  it('gives a cut-off name, description and compact meta a hint with the full text and a tab stop', async () => {
    cutOffTexts();

    const row = {name: 'x', version: '1', description: 'A full package description', status: 'installed',
      compact: true} as const;
    const app = mount(PackageNameCell, {target: host, props: {row, value: row.name, colId: 'name'}});

    flushSync();

    const name = host.querySelector('.package-name');
    const description = host.querySelector('.package-description');
    const meta = host.querySelector('.package-compact-meta');

    expect(hintOf(name)).toBe('x');
    expect(hintOf(description)).toBe('A full package description');
    expect(hintOf(meta)).toBe('1 · Installed');

    for (const element of [name, description, meta]) {
      expect(element?.getAttribute('tabindex')).toBe('0');
      expect(element?.hasAttribute('title')).toBe(false);
      expect(isHiddenFromAssistiveTech(element)).toBe(false);
    }

    await unmount(app);
  });

  it('adds no hint and no tab stop to a text that fits', async () => {
    const row = {name: 'x', version: '1', description: 'Short', status: 'installed'} satisfies PackageEntry;
    const app = mount(PackageNameCell, {target: host, props: {row, value: row.name, colId: 'name'}});

    flushSync();

    for (const selector of ['.package-name', '.package-description']) {
      expect(hintOf(host.querySelector(selector))).toBe('');
      expect(host.querySelector(selector)?.hasAttribute('tabindex')).toBe(false);
    }

    await unmount(app);
  });

  it('lets the description wrap in a compact row', async () => {
    const row = {name: 'x', version: '1', description: 'Wraps', status: 'installed', compact: true} as const;
    const app = mount(PackageNameCell, {target: host, props: {row, value: row.name, colId: 'name'}});

    flushSync();
    expect(host.querySelector('.package-description')?.classList.contains('wrap')).toBe(true);
    await unmount(app);
  });

  it('omits the description line when the package description is empty', async () => {
    const row = {name: 'x', version: '1', description: '', status: 'installed'} satisfies PackageEntry;
    const app = mount(PackageNameCell, {target: host, props: {row, value: row.name, colId: 'name'}});

    flushSync();

    expect(host.querySelector('.package-description')).toBeNull();
    await unmount(app);
  });

  it('version cell shows the new version and hints the full version only when it is cut off', async () => {
    const row = {
      name: 'x',
      version: 'a-very-long-version-1234',
      description: '',
      status: 'update_available',
      newVersion: '2.0.0',
    } satisfies PackageEntry;
    const fits = mount(PackageVersionCell, {target: host, props: {row, value: row.version, colId: 'version'}});

    flushSync();
    expect(host.textContent).toContain('2.0.0');
    expect(hintOf(host.querySelector('.ver-value'))).toBe('');
    expect(host.querySelector('.ver-value')?.hasAttribute('tabindex')).toBe(false);
    await unmount(fits);
    cutOffTexts();

    const cutOff = mount(PackageVersionCell, {target: host, props: {row, value: row.version, colId: 'version'}});

    flushSync();

    const value = host.querySelector('.ver-value');

    expect(hintOf(value)).toBe('a-very-long-version-1234');
    expect(value?.getAttribute('tabindex')).toBe('0');
    expect(value?.hasAttribute('title')).toBe(false);
    expect(isHiddenFromAssistiveTech(value)).toBe(false);
    await unmount(cutOff);
  });

  it.each(
    [
      {locale: 'en', status: 'installed', label: 'Installed'},
      {locale: 'en', status: 'update_available', label: 'Update available'},
      {locale: 'en', status: 'available', label: 'Available'},
      {locale: 'ru', status: 'installed', label: 'Установлен'},
      {locale: 'ru', status: 'update_available', label: 'Есть обновление'},
      {locale: 'ru', status: 'available', label: 'Доступен'},
    ] as const,
  )('translates $status status in $locale', async ({locale, status, label}) => {
    appState.locale = locale;

    const row = {name: 'x', version: '1', description: '', status} satisfies PackageEntry;
    const app = mount(PackageStatusCell, {target: host, props: {row, value: row.status, colId: 'status'}});

    flushSync();

    expect(host.textContent?.trim()).toBe(label);
    await unmount(app);
  });
});
