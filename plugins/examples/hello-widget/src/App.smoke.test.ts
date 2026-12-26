import {flushSync, mount, unmount} from 'svelte';
import {expect, it, vi} from 'vitest';
import {createTestBackend, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import App from './App.svelte';
import en from '../i18n/en.json';

it('calls the route id and displays its greeting', async () => {
  const backend = createTestBackend({hello: {message: 'Hello test'}});
  const fixture = createTestPluginContext({
    backend,
    i18n: createTestI18n(en),
  });
  const signal = fixture.context.signal;
  const root = document.createElement('div');

  document.body.append(root);

  const app = mount(
    App,
    {
      target: root,
      props: {ctx: fixture.context},
    },
  );

  try {
    flushSync();
    root.querySelector<HTMLElement>('[data-testid="greet"]')?.click();
    await vi.waitFor(() => expect(root.textContent).toContain('Hello test'));
    expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json', signal}}]);
  } finally {
    await unmount(app);
    fixture.unmount();
    root.remove();
  }
});
