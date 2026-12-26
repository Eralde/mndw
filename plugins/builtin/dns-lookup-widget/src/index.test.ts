// @vitest-environment happy-dom
import type {PluginContext} from '@mndw/sdk';
import {type TestBackend, createTestBackend, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import type {MndwButton, MndwInput} from '@mndw/ui';
import {afterEach, describe, expect, it, vi} from 'vitest';
import enCatalog from '../i18n/en.json';
import ruCatalog from '../i18n/ru.json';
import {createInstance} from './index.js';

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

function fakeContext(
  backend: TestBackend = createTestBackend({lookup: {method: 'GET'}}),
  options: {i18n?: ReturnType<typeof createTestI18n>; instanceId?: string} = {},
): PluginContext {
  backends.push(backend);

  const fixture = createTestPluginContext({
    backend,
    i18n: options.i18n ?? createTestI18n(enCatalog),
    instanceId: options.instanceId ?? 'test-id',
  });

  fixtures.push(fixture);

  return fixture.context;
}

function queryElement<T extends Element>(container: Element, selector: string): T {
  const element = container.querySelector<T>(selector);

  if (element === null) {
    throw new Error(`Missing element: ${selector}`);
  }

  return element;
}

function submitForm(container: Element): void {
  const form = queryElement<HTMLFormElement>(container, 'form');

  form.dispatchEvent(new SubmitEvent('submit', {bubbles: true, cancelable: true}));
}

describe('createInstance', () => {
  it('renders idle view on mount', () => {
    const container = document.createElement('div');
    const ctx = fakeContext();
    const instance = createInstance(container, ctx);

    expect(container.querySelector('.dns-lookup-widget')).not.toBeNull();
    expect(container.querySelector('form')).not.toBeNull();
    expect(container.textContent).toContain('Enter a hostname');
    expect(container.querySelector('mndw-input')).not.toBeNull();
    expect(container.querySelector('mndw-button')).not.toBeNull();
    expect(container.querySelector('.dns-lookup-widget__input')).not.toBeNull();
    expect(container.querySelector('.dns-lookup-widget__btn')).not.toBeNull();

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');
    const button = queryElement<MndwButton>(container, '.dns-lookup-widget__btn');
    const controlRow = queryElement<HTMLElement>(container, '.dns-lookup-widget__control-row');

    const label = queryElement<HTMLLabelElement>(container, '.dns-lookup-widget__label');

    expect(label.htmlFor).toBe(input.id);
    expect(input.id).toBe('dns-lookup-widget__test-id__hostname');
    expect(controlRow.contains(input)).toBe(true);
    expect(controlRow.contains(button)).toBe(true);
    expect(input.name).toBe('hostname');
    expect(input.type).toBe('text');
    expect(button.type).toBe('submit');
    expect(button.variant).toBe('primary');
    expect(input.getAttribute('aria-describedby')).toBe('dns-lookup-widget__test-id__hostname-hint');

    // A short tile hides the label with CSS only; the button's name is its own text, next to a search icon.
    expect(button.textContent).toBe('Lookup');
    expect(button.querySelector('mndw-icon')?.getAttribute('name')).toBe('search');
    expect(button.querySelector('.dns-lookup-widget__btn-label')?.textContent).toBe('Lookup');

    instance.unmount();
    expect(container.children.length).toBe(0);
  });

  it('uses unique ids and instance-scoped label references when mounted twice', () => {
    const firstContainer = document.createElement('div');
    const secondContainer = document.createElement('div');

    document.body.append(firstContainer, secondContainer);

    const first = createInstance(firstContainer, fakeContext(undefined, {instanceId: 'dash:1'}));
    const second = createInstance(secondContainer, fakeContext(undefined, {instanceId: 'dash:2'}));

    const ids = [...document.querySelectorAll('[id]')].map((element) => element.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(ids).size).toBe(4);

    const firstInput = queryElement<MndwInput>(firstContainer, '.dns-lookup-widget__input');
    const firstLabel = queryElement<HTMLLabelElement>(firstContainer, '.dns-lookup-widget__label');
    const firstHint = queryElement<HTMLElement>(firstContainer, '.dns-lookup-widget__hint');
    const secondInput = queryElement<MndwInput>(secondContainer, '.dns-lookup-widget__input');
    const secondLabel = queryElement<HTMLLabelElement>(secondContainer, '.dns-lookup-widget__label');
    const secondHint = queryElement<HTMLElement>(secondContainer, '.dns-lookup-widget__hint');

    expect(firstInput.id).toBe('dns-lookup-widget__dash-1__hostname');
    expect(secondInput.id).toBe('dns-lookup-widget__dash-2__hostname');
    expect(firstLabel.htmlFor).toBe(firstInput.id);
    expect(secondLabel.htmlFor).toBe(secondInput.id);
    expect(firstInput.getAttribute('aria-describedby')).toBe(firstHint.id);
    expect(secondInput.getAttribute('aria-describedby')).toBe(secondHint.id);
    expect(document.getElementById(firstInput.id)).toBe(firstInput);
    expect(document.getElementById(secondInput.id)).toBe(secondInput);
    expect(document.getElementById(firstHint.id)).toBe(firstHint);
    expect(document.getElementById(secondHint.id)).toBe(secondHint);
    expect(firstContainer.contains(secondInput)).toBe(false);
    expect(secondContainer.contains(firstInput)).toBe(false);

    first.unmount();
    second.unmount();
    firstContainer.remove();
    secondContainer.remove();
  });

  it('shows loading state when lookup is clicked', async () => {
    const container = document.createElement('div');
    const backend = createTestBackend({lookup: {method: 'GET'}});
    const ctx = fakeContext(backend);

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'example.com';

    submitForm(container);

    expect(container.textContent).toContain('Looking up example.com');
    expect(queryElement<HTMLElement>(container, '.dns-lookup-widget__status').getAttribute('aria-live')).toBe(
      'polite',
    );
    expect(queryElement<HTMLElement>(container, '.dns-lookup-widget__status').getAttribute('aria-busy')).toBe(
      'true',
    );

    await vi.waitFor(() => {
      expect(backend.calls).toEqual([
        {kind: 'call', id: 'lookup', options: {as: 'json', query: {hostname: 'example.com'}}},
      ]);
    });
  });

  it('submits through the native form once', async () => {
    const container = document.createElement('div');
    const backend = createTestBackend({lookup: {method: 'GET'}});
    const ctx = fakeContext(backend);

    createInstance(container, ctx);

    const form = queryElement<HTMLFormElement>(container, 'form');
    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'example.com';

    form.dispatchEvent(new SubmitEvent('submit', {bubbles: true, cancelable: true}));

    await vi.waitFor(() => {
      expect(backend.callsOf('call')).toHaveLength(1);
    });
  });

  it('shows error for empty hostname', () => {
    const container = document.createElement('div');
    const ctx = fakeContext();

    createInstance(container, ctx);

    submitForm(container);

    expect(container.textContent).toContain('Please enter a hostname');
  });

  it('maps backend failures to localized generic copy without exposing details', async () => {
    const container = document.createElement('div');
    const ctx = fakeContext(createTestBackend({
      lookup: {
        success: false,
        error: 'LOOKUP_FAILED',
        message: 'lookup nope.invalid on 127.0.0.1:53: i/o timeout',
      },
    }));

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'nope.invalid';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Lookup failed');
      expect(container.textContent).not.toContain('LOOKUP_FAILED');
      expect(container.textContent).not.toContain('127.0.0.1:53');
      expect(input.disabled).toBe(false);
    });
  });

  it('maps unknown backend codes to the same localized generic copy', async () => {
    const container = document.createElement('div');
    const ctx = fakeContext(createTestBackend({
      lookup: {
        success: false,
        error: 'UNKNOWN_CODE',
        message: 'internal resolver details',
      },
    }));

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'unknown.invalid';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Lookup failed');
      expect(container.textContent).not.toContain('UNKNOWN_CODE');
      expect(container.textContent).not.toContain('internal resolver details');
    });
  });

  it('rerenders active error copy after locale changes', () => {
    const container = document.createElement('div');
    const i18n = createTestI18n(enCatalog);
    const ctx = fakeContext(undefined, {i18n});

    createInstance(container, ctx);
    submitForm(container);

    expect(container.textContent).toContain('Please enter a hostname');

    i18n.setLocale('ru', ruCatalog);

    expect(container.textContent).toContain('Введите имя хоста');
    expect(container.textContent).not.toContain('Please enter a hostname');
  });

  it('shows a generic failure when the manifest declares no backend', async () => {
    const container = document.createElement('div');
    const fixture = createTestPluginContext({i18n: createTestI18n(enCatalog)});

    fixtures.push(fixture);
    createInstance(container, fixture.context);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'example.com';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('Lookup failed');
    });
  });

  it('shows result on successful lookup', async () => {
    const container = document.createElement('div');
    const ctx = fakeContext(createTestBackend({
      lookup: {
        success: true,
        hostname: 'localhost',
        addresses: ['127.0.0.1', '::1'],
        durationMs: 1.5,
      },
    }));

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'localhost';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('127.0.0.1');
      expect(container.textContent).toContain('::1');
      expect(container.textContent).toContain('1.5 ms');
      expect(queryElement<HTMLElement>(container, '.dns-lookup-widget__status').getAttribute('aria-busy'))
        .toBeNull();
    });
  });

  it('shows not-found for NXDOMAIN response', async () => {
    const container = document.createElement('div');
    const ctx = fakeContext(createTestBackend({
      lookup: {
        success: false,
        error: 'NXDOMAIN',
        message: 'hostname not found',
        hostname: 'nope.invalid',
      },
    }));

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'nope.invalid';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('not found');
    });
  });

  it.each([
    ['TIMEOUT', 'timed out'],
    ['INVALID_HOSTNAME', 'not a valid hostname'],
  ])('shows specific copy for the %s backend code', async (error, copy) => {
    const container = document.createElement('div');
    const ctx = fakeContext(createTestBackend({
      lookup: {success: false, error, message: 'details'},
    }));

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'example.com';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain(copy);
      expect(container.textContent).not.toContain('details');
    });
  });

  it('sends an internationalized name as punycode and shows it as typed', async () => {
    const container = document.createElement('div');
    const backend = createTestBackend({
      lookup: {
        success: true,
        hostname: 'xn--bcher-kva.example',
        addresses: ['192.0.2.1'],
        durationMs: 2,
      },
    });
    const ctx = fakeContext(backend);

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');

    input.value = 'bücher.example';

    submitForm(container);

    await vi.waitFor(() => {
      expect(container.textContent).toContain('192.0.2.1');
    });

    expect(backend.calls).toEqual([
      {kind: 'call', id: 'lookup', options: {as: 'json', query: {hostname: 'xn--bcher-kva.example'}}},
    ]);
    expect(container.textContent).toContain('bücher.example');
    expect(container.textContent).not.toContain('xn--');
  });

  it('cleans up event listeners on unmount', () => {
    const container = document.createElement('div');
    const ctx = fakeContext();
    const instance = createInstance(container, ctx);

    instance.unmount();

    expect(() => instance.unmount()).not.toThrow();
  });

  it('updates controls and result surface without remounting', () => {
    const container = document.createElement('div');
    const i18n = createTestI18n({
      'hostname-label': 'Hostname label EN',
      'hostname-hint': 'Hostname hint EN',
      'hostname': 'Hostname EN',
      'lookup': 'Lookup EN',
      'idle': 'Idle EN',
    });
    const ctx = fakeContext(undefined, {i18n});

    createInstance(container, ctx);

    const input = queryElement<MndwInput>(container, '.dns-lookup-widget__input');
    const button = queryElement<MndwButton>(container, '.dns-lookup-widget__btn');
    const label = queryElement<HTMLLabelElement>(container, '.dns-lookup-widget__label');
    const hint = queryElement<HTMLElement>(container, '.dns-lookup-widget__hint');
    const result = queryElement<HTMLElement>(container, '.dns-lookup-widget__status');

    expect(label.textContent).toBe('Hostname label EN');
    expect(hint.textContent).toBe('Hostname hint EN');
    expect(result.textContent).toContain('Idle EN');
    i18n.setLocale(
      'ru',
      {
        'hostname-label': 'Имя RU',
        'hostname-hint': 'Подсказка RU',
        'hostname': 'Имя RU',
        'lookup': 'Найти RU',
        'idle': 'Простой RU',
      },
    );

    expect(input.placeholder).toBe('Имя RU');
    expect(label.textContent).toBe('Имя RU');
    expect(hint.textContent).toBe('Подсказка RU');
    expect(button.textContent).toBe('Найти RU');
    expect(container.querySelector('.dns-lookup-widget__status')).toBe(result);
    expect(result.textContent).toContain('Простой RU');
  });
});
