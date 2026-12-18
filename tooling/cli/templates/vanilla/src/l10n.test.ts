// @vitest-environment happy-dom

import type {PluginContext} from '@mndw/sdk';
// __MNDW_BACKEND_ONLY_START__
import {
  type TestBackend,
  createTestBackend,
  createTestI18n,
  createTestPluginContext,
  testBackendErrors,
} from '@mndw/sdk/testing';
// __MNDW_BACKEND_ONLY_END__
// __MNDW_NO_BACKEND_START__
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
// __MNDW_NO_BACKEND_END__
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createInstance} from './index.js';

type TestI18n = ReturnType<typeof createTestI18n>;

const fixtures: Array<{unmount(): void}> = [];
// __MNDW_BACKEND_ONLY_START__
const backends: TestBackend[] = [];
// __MNDW_BACKEND_ONLY_END__

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }
  // __MNDW_BACKEND_ONLY_START__

  for (const backend of backends.splice(0)) {
    backend.assertNoUnexpected();
  }
  // __MNDW_BACKEND_ONLY_END__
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
  status: {'backend-response': 'Русский результат'},
  error: {'backend-unavailable': 'Ошибка'},
};

const pageContext = (i18n: TestI18n): PluginContext => {
  const fixture = createTestPluginContext({i18n, kind: 'page'});

  fixtures.push(fixture);

  return fixture.context;
};

const widgetContext = (i18n: TestI18n, setTileTitle: (title: string) => void): PluginContext => {
  const fixture = createTestPluginContext({i18n});

  fixtures.push(fixture);

  return {...fixture.context, setTileTitle};
};

describe('generated vanilla locale reactivity', () => {
  it('updates the visible title without remounting', () => {
    const i18n = createTestI18n(en, 'en');
    const root = document.createElement('div');
    const instance = createInstance(root, pageContext(i18n));
    const title = root.querySelector('h1');
    // __MNDW_BACKEND_ONLY_START__
    const button = root.querySelector('mndw-button');
    const result = root.querySelector('[data-testid="backend-result"]');
    // __MNDW_BACKEND_ONLY_END__

    expect(title?.textContent).toBe(en.plugin.title);
    expect(root.querySelector('section')?.getAttribute('aria-labelledby')).toBe(title?.id);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toBe(en.action['call-backend']);
    expect(result?.textContent).toBe(en.status['backend-response']);
    // __MNDW_BACKEND_ONLY_END__
    i18n.setLocale('ru', ru);

    expect(title?.textContent).toBe(ru.plugin.title);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toBe(ru.action['call-backend']);
    expect(result?.textContent).toBe(ru.status['backend-response']);
    // __MNDW_BACKEND_ONLY_END__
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
  // __MNDW_BACKEND_ONLY_START__

  it('calls the backend when the shared button is clicked', async () => {
    const backend = createTestBackend({hello: {message: 'hello'}});
    const i18n = createTestI18n(en, 'en');
    const fixture = createTestPluginContext({i18n, backend});
    const root = document.createElement('div');
    const instance = createInstance(root, fixture.context);

    backends.push(backend);
    fixtures.push(fixture);
    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json'}}]);
      expect(root.querySelector('[data-testid="backend-result"]')?.textContent).toBe('English result: hello');
    });

    instance.unmount();
  });

  it('shows the localized error when the backend call fails', async () => {
    const backend = createTestBackend({hello: testBackendErrors.unavailable('hello')});
    const i18n = createTestI18n(en, 'en');
    const fixture = createTestPluginContext({i18n, backend});
    const root = document.createElement('div');
    const instance = createInstance(root, fixture.context);

    backends.push(backend);
    fixtures.push(fixture);
    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(root.querySelector('[data-testid="backend-result"]')?.textContent).toBe(en.error['backend-unavailable']);
    });

    instance.unmount();
  });
  // __MNDW_BACKEND_ONLY_END__
});
