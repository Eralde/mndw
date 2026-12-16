// @vitest-environment happy-dom

import type {PluginContext} from '@mndw/sdk';
// __MNDW_BACKEND_ONLY_START__
import {createTestBackend, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
// __MNDW_BACKEND_ONLY_END__
// __MNDW_NO_BACKEND_START__
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
// __MNDW_NO_BACKEND_END__
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createInstance} from './index.js';

const fixtures: Array<{unmount(): void}> = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }
});

const contextFor = (
  i18n: ReturnType<typeof createTestI18n>,
  kind: 'widget' | 'page' = 'page',
  setTileTitle = vi.fn(),
): PluginContext => {
  const fixture = createTestPluginContext({i18n, kind});

  fixtures.push(fixture);

  return {
    ...fixture.context,
    ...(kind === 'widget' ? {setTileTitle} : {}),
  } as PluginContext;
};

describe('generated vanilla locale reactivity', () => {
  it('updates the visible title without remounting', () => {
    const en = {l10n: {title: 'Plugin title', button: 'Run English', result: 'English result', error: 'Error'}};
    const ru = {l10n: {title: 'Заголовок', button: 'Запустить', result: 'Русский результат', error: 'Ошибка'}};
    const i18n = createTestI18n(en, 'en');
    const root = document.createElement('div');
    const instance = createInstance(root, contextFor(i18n));
    const title = root.querySelector('h1');
    // __MNDW_BACKEND_ONLY_START__
    const button = root.querySelector('mndw-button');
    const result = root.querySelector('[data-testid="l10n-result"]');
    // __MNDW_BACKEND_ONLY_END__

    expect(title?.textContent).toBe(en.l10n.title);
    expect(root.querySelector('section')?.getAttribute('aria-labelledby')).toBe(title?.id);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toBe(en.l10n.button);
    expect(result?.textContent).toBe(en.l10n.result);
    // __MNDW_BACKEND_ONLY_END__
    i18n.setLocale('ru', ru);

    expect(title?.textContent).toBe(ru.l10n.title);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toBe(ru.l10n.button);
    expect(result?.textContent).toBe(ru.l10n.result);
    // __MNDW_BACKEND_ONLY_END__
    instance.unmount();
  });

  it('sets a translated host title for widgets without drawing an internal heading', () => {
    const en = {l10n: {title: 'Plugin title', button: 'Run', result: 'Result', error: 'Error'}};
    const ru = {l10n: {title: 'Заголовок', button: 'Запустить', result: 'Результат', error: 'Ошибка'}};
    const i18n = createTestI18n(en, 'en');
    const setTileTitle = vi.fn();
    const root = document.createElement('div');
    const instance = createInstance(root, contextFor(i18n, 'widget', setTileTitle));

    expect(setTileTitle).toHaveBeenLastCalledWith(en.l10n.title);
    expect(root.querySelector('h1, h2')).toBeNull();
    expect(root.firstElementChild?.hasAttribute('aria-labelledby')).toBe(false);
    i18n.setLocale('ru', ru);

    expect(setTileTitle).toHaveBeenLastCalledWith(ru.l10n.title);
    instance.unmount();
  });
  // __MNDW_BACKEND_ONLY_START__

  it('calls the backend when the shared button is clicked', async () => {
    const backend = createTestBackend({hello: {message: 'hello'}});
    const i18n = createTestI18n({
      l10n: {title: 'Plugin title', button: 'Run', result: 'Backend response', error: 'Unavailable'},
    });
    const fixture = createTestPluginContext({i18n, backend});
    const root = document.createElement('div');
    const instance = createInstance(root, fixture.context);

    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json'}}]);
      expect(root.querySelector('[data-testid="l10n-result"]')?.textContent).toBe('Backend response: hello');
    });

    instance.unmount();
    fixture.unmount();
  });
  // __MNDW_BACKEND_ONLY_END__
});
