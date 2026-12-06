import {flushSync, mount, unmount} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  type BackendClient,
  BackendDisabled,
  BackendNotApproved,
  BackendUnavailable,
  type PluginContext,
} from '@mndw/sdk';
import {type TestBackendRoute, createTestBackend, createTestPluginContext, testBackendErrors} from '@mndw/sdk/testing';
import App from './App.svelte';
import {createContainer, createI18n} from './test-helpers.js';

const mounted: Array<ReturnType<typeof mount>> = [];
const fixtures: Array<{unmount(): void}> = [];

function mountApp(backend: BackendClient, signal?: AbortSignal): HTMLElement {
  const container = createContainer();
  const fixture = createTestPluginContext({backend, i18n: createI18n()});

  fixtures.push(fixture);

  const ctx: PluginContext = signal === undefined ? fixture.context : {...fixture.context, signal};

  mounted.push(mount(App, {target: container, props: {ctx}}));
  flushSync();

  return container;
}

function clickGreet(container: HTMLElement): void {
  container.querySelector<HTMLElement>('[data-testid="greet"]')?.click();
  flushSync();
}

afterEach(async () => {
  for (const app of mounted.splice(0)) {
    await unmount(app);
  }

  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }

  document.body.replaceChildren();
});

describe('Hello widget', () => {
  it('uses the shared UI button for the greeting action', () => {
    const container = mountApp(createTestBackend({}));

    expect(container.querySelector('[data-testid="greet"]')?.tagName).toBe('MNDW-BUTTON');
  });

  it('fetches and renders a non-empty greeting message', async () => {
    const signal = new AbortController().signal;
    const backend = createTestBackend({hello: {message: 'hello from the test'}});
    const container = mountApp(backend, signal);

    clickGreet(container);

    await vi.waitFor(() => expect(container.querySelector('[role="status"]')?.textContent).toBe('hello from the test'));
    expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json', signal}}]);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('hello from the test');
  });

  it('shows the generic error for a non-OK response', async () => {
    const container = mountApp(createTestBackend({hello: new Response('unavailable', {status: 503})}));

    clickGreet(container);

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not load the greeting.');
  });

  it.each<[string, TestBackendRoute, string]>(
    [
      ['invalid JSON', '{not json', 'Could not load the greeting.'],
      ['missing message', {message: ''}, 'Could not load the greeting.'],
    ],
  )('shows the generic error for %s', async (_name, hello, expectedMessage) => {
    const container = mountApp(createTestBackend({hello}));

    clickGreet(container);

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(expectedMessage);
  });

  it('shows the generic error for an undeclared backend', async () => {
    const fixture = createTestPluginContext();
    const container = mountApp(fixture.context.backend);

    clickGreet(container);

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Could not load the greeting.');
    fixture.unmount();
  });

  it.each<[string, TestBackendRoute, string]>([
    [BackendNotApproved.name, testBackendErrors.notApproved('hello'), 'Approve the backend before running it.'],
    [BackendDisabled.name, testBackendErrors.disabled('hello'), 'Enable the backend before running it.'],
    [BackendUnavailable.name, testBackendErrors.unavailable('hello'), 'Backend is temporarily unavailable.'],
    [Error.name, () => Promise.reject(new Error('hello')), 'Could not load the greeting.'],
  ])('shows the actionable message for %s', async (_name, hello, message) => {
    const container = mountApp(createTestBackend({hello}));

    clickGreet(container);

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(message);
  });

  it('does not let a pending request update state after component teardown', async () => {
    let resolveCall: (value: {message: string}) => void = () => undefined;
    const pending = new Promise<{message: string}>((resolve) => {
      resolveCall = resolve;
    });
    const controller = new AbortController();
    const container = mountApp(createTestBackend({hello: () => pending}), controller.signal);
    const app = mounted.pop();

    if (app === undefined) {
      throw new Error('Expected mounted component');
    }

    container.querySelector<HTMLElement>('[data-testid="greet"]')?.click();
    flushSync();
    controller.abort();
    await unmount(app);
    resolveCall({message: 'late greeting'});
    await Promise.resolve();

    expect(container.childElementCount).toBe(0);
  });
});
