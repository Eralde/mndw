// @vitest-environment happy-dom

// Registers the JIT compiler before the SDK imports @angular/common.
import '@angular/compiler';
import type {PluginContext} from '@mndw/sdk';
// __MNDW_BACKEND_ONLY_START__
import {createTestBackend, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
// __MNDW_BACKEND_ONLY_END__
// __MNDW_NO_BACKEND_START__
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
// __MNDW_NO_BACKEND_END__
import {describe, expect, it, vi} from 'vitest';
import {createInstance} from './index.js';

async function stabilize(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('generated Angular locale reactivity', () => {
  it('updates the visible title without remounting', async () => {
    const en = {l10n: {title: 'Plugin title', button: 'Run English', result: 'English result', error: 'Error'}};
    const ru = {l10n: {title: 'Заголовок', button: 'Запустить', result: 'Русский результат', error: 'Ошибка'}};
    const i18n = createTestI18n(en, 'en');
    const root = document.createElement('div');
    const pageFixture = createTestPluginContext({i18n, kind: 'page'});
    const instance = await createInstance(root, pageFixture.context);
    await stabilize();
    const title = root.querySelector('h1');
    // __MNDW_BACKEND_ONLY_START__
    const button = root.querySelector('mndw-button');
    const result = root.querySelector('[data-testid="l10n-result"]');
    // __MNDW_BACKEND_ONLY_END__

    expect(title?.textContent).toBe(en.l10n.title);
    expect(root.querySelector('section')?.getAttribute('aria-labelledby')).toBe(title?.id);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toContain(en.l10n.button);
    expect(result?.textContent?.trim()).toBe(en.l10n.result);
    // __MNDW_BACKEND_ONLY_END__
    i18n.setLocale('ru', ru);
    await stabilize();

    expect(title?.textContent).toBe(ru.l10n.title);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toContain(ru.l10n.button);
    expect(result?.textContent?.trim()).toBe(ru.l10n.result);
    // __MNDW_BACKEND_ONLY_END__
    instance.unmount();
    pageFixture.unmount();
  });

  it('sets a translated host title for widgets without drawing an internal heading', async () => {
    const en = {l10n: {title: 'Plugin title', button: 'Run', result: 'Result', error: 'Error'}};
    const ru = {l10n: {title: 'Заголовок', button: 'Запустить', result: 'Результат', error: 'Ошибка'}};
    const i18n = createTestI18n(en, 'en');
    const setTileTitle = vi.fn();
    const fixture = createTestPluginContext({i18n});
    const context = {...fixture.context, setTileTitle} as PluginContext;
    const root = document.createElement('div');
    const instance = await createInstance(root, context);
    await stabilize();

    expect(setTileTitle).toHaveBeenLastCalledWith(en.l10n.title);
    expect(root.querySelector('h1, h2')).toBeNull();
    expect(root.querySelector('section')?.hasAttribute('aria-labelledby')).toBe(false);
    i18n.setLocale('ru', ru);
    await stabilize();

    expect(setTileTitle).toHaveBeenLastCalledWith(ru.l10n.title);
    instance.unmount();
    fixture.unmount();
  });
  // __MNDW_BACKEND_ONLY_START__

  it('calls the backend when the shared button is clicked', async () => {
    const backend = createTestBackend({hello: {message: 'hello'}});
    const i18n = createTestI18n({
      l10n: {title: 'Plugin title', button: 'Run', result: 'Backend response', error: 'Unavailable'},
    });
    const fixture = createTestPluginContext({i18n, backend});
    const root = document.createElement('div');
    const instance = await createInstance(root, fixture.context);
    await stabilize();

    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json'}}]);
      expect(root.querySelector('[data-testid="l10n-result"]')?.textContent?.trim()).toBe('Backend response: hello');
    });

    instance.unmount();
    fixture.unmount();
  });
  // __MNDW_BACKEND_ONLY_END__
});
