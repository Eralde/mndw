// @vitest-environment happy-dom

import type {PluginContext} from '@mndw/sdk';
import {type TestBackend, createTestBackend, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {createInstance} from './index.js';

type TestI18n = ReturnType<typeof createTestI18n>;

const fixtures: Array<{unmount(): void}> = [];
const backends: TestBackend[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }

  for (const backend of backends.splice(0)) {
    backend.assertNoUnexpected();
  }
});

const en = {
  plugin: {title: 'Plugin title'},
  action: {'call-backend': 'Run English'},
  status: {'backend-response': 'English result'},
  error: {'backend-unavailable': 'Error'},
};
const ru = {
  plugin: {title: 'Заголовок'},
  action: {'call-backend': 'Запустить'},
  status: {'backend-response': 'Русский result'},
  error: {'backend-unavailable': 'Ошибка'},
};

const pageContext = (i18n: TestI18n, backend?: TestBackend): PluginContext => {
  if (backend !== undefined) {
    backends.push(backend);
  }

  const fixture = createTestPluginContext({i18n, backend, kind: 'page'});

  fixtures.push(fixture);

  return fixture.context;
};

const widgetContext = (i18n: TestI18n, setTileTitle: (title: string) => void): PluginContext => {
  const fixture = createTestPluginContext({i18n});

  fixtures.push(fixture);

  return {...fixture.context, setTileTitle};
};

describe('generated Go locale reactivity', () => {
  it('updates visible control and result without remounting', () => {
    const i18n = createTestI18n(en, 'en');
    const root = document.createElement('div');
    const instance = createInstance(root, pageContext(i18n));
    const title = root.querySelector('h1');
    const button = root.querySelector('mndw-button');
    const result = root.querySelector('[data-testid="backend-result"]');

    expect(title?.textContent).toBe(en.plugin.title);
    expect(root.querySelector('section')?.getAttribute('aria-labelledby')).toBe(title?.id);
    expect(button?.textContent).toBe(en.action['call-backend']);
    expect(result?.textContent?.trim()).toBe(en.status['backend-response']);
    i18n.setLocale('ru', ru);

    expect(title?.textContent).toBe(ru.plugin.title);
    expect(button?.textContent).toBe(ru.action['call-backend']);
    expect(result?.textContent?.trim()).toBe(ru.status['backend-response']);
    instance.unmount();
  });

  it('sets a translated host title for widgets without drawing an internal heading', () => {
    const i18n = createTestI18n(en, 'en');
    const setTileTitle = vi.fn();
    const root = document.createElement('div');
    const instance = createInstance(root, widgetContext(i18n, setTileTitle));

    expect(setTileTitle).toHaveBeenLastCalledWith(en.plugin.title);
    expect(root.querySelector('h1, h2')).toBeNull();
    expect(root.firstElementChild?.hasAttribute('aria-labelledby')).toBe(false);
    i18n.setLocale('ru', ru);

    expect(setTileTitle).toHaveBeenLastCalledWith(ru.plugin.title);
    instance.unmount();
  });

  it('updates the localized result label after a backend response', async () => {
    const i18n = createTestI18n(en, 'en');
    const backend = createTestBackend({hello: {message: 'hello'}});
    const root = document.createElement('div');
    const instance = createInstance(root, pageContext(i18n, backend));
    const result = root.querySelector('[data-testid="backend-result"]');

    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(result?.textContent?.trim()).toBe('English result: hello');
    });

    i18n.setLocale('ru', ru);

    expect(result?.textContent?.trim()).toBe('Русский result: hello');
    instance.unmount();
  });
});
