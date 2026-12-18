// @vitest-environment happy-dom

// Registers the JIT compiler before the SDK imports @angular/common.
import '@angular/compiler';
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

async function stabilize(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

describe('generated Angular locale reactivity', () => {
  it('updates the visible title without remounting', async () => {
    const i18n = createTestI18n(en, 'en');
    const root = document.createElement('div');
    const pageFixture = createTestPluginContext({i18n, kind: 'page'});

    fixtures.push(pageFixture);

    const instance = await createInstance(root, pageFixture.context);

    await stabilize();

    const title = root.querySelector('h1');
    // __MNDW_BACKEND_ONLY_START__
    const button = root.querySelector('mndw-button');
    const result = root.querySelector('[data-testid="backend-result"]');
    // __MNDW_BACKEND_ONLY_END__

    expect(title?.textContent).toBe(en.plugin.title);
    expect(root.querySelector('section')?.getAttribute('aria-labelledby')).toBe(title?.id);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toContain(en.action['call-backend']);
    expect(result?.textContent?.trim()).toBe(en.status['backend-response']);
    // __MNDW_BACKEND_ONLY_END__
    i18n.setLocale('ru', ru);
    await stabilize();

    expect(title?.textContent).toBe(ru.plugin.title);
    // __MNDW_BACKEND_ONLY_START__
    expect(button?.textContent).toContain(ru.action['call-backend']);
    expect(result?.textContent?.trim()).toBe(ru.status['backend-response']);
    // __MNDW_BACKEND_ONLY_END__
    instance.unmount();
  });

  it('sets a translated host title for widgets without drawing an internal heading', async () => {
    const i18n = createTestI18n(en, 'en');
    const setTileTitle = vi.fn();
    const fixture = createTestPluginContext({i18n});

    fixtures.push(fixture);

    const context = {...fixture.context, setTileTitle} as PluginContext;
    const root = document.createElement('div');
    const instance = await createInstance(root, context);

    await stabilize();

    expect(setTileTitle).toHaveBeenLastCalledWith(en.plugin.title);
    expect(root.querySelector('h1, h2')).toBeNull();
    expect(root.querySelector('section')?.hasAttribute('aria-labelledby')).toBe(false);
    i18n.setLocale('ru', ru);
    await stabilize();

    expect(setTileTitle).toHaveBeenLastCalledWith(ru.plugin.title);
    instance.unmount();
  });
  // __MNDW_BACKEND_ONLY_START__

  it('calls the backend when the shared button is clicked', async () => {
    const backend = createTestBackend({hello: {message: 'hello'}});
    const i18n = createTestI18n(en, 'en');
    const fixture = createTestPluginContext({i18n, backend});

    backends.push(backend);
    fixtures.push(fixture);

    const root = document.createElement('div');
    const instance = await createInstance(root, fixture.context);

    await stabilize();

    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json'}}]);
      expect(root.querySelector('[data-testid="backend-result"]')?.textContent?.trim()).toBe('English result: hello');
    });

    instance.unmount();
  });

  it('shows the localized error when the backend call fails', async () => {
    const backend = createTestBackend({hello: testBackendErrors.unavailable('hello')});
    const i18n = createTestI18n(en, 'en');
    const fixture = createTestPluginContext({i18n, backend});

    backends.push(backend);
    fixtures.push(fixture);

    const root = document.createElement('div');
    const instance = await createInstance(root, fixture.context);

    await stabilize();

    root.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(root.querySelector('[data-testid="backend-result"]')?.textContent?.trim()).toBe(
        en.error['backend-unavailable'],
      );
    });

    instance.unmount();
  });
  // __MNDW_BACKEND_ONLY_END__
});
