import {of} from 'rxjs';
import {flushSync, mount, unmount} from 'svelte';
import {expect, it, vi} from 'vitest';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import App from './App.svelte';
import en from '../i18n/en.json';

it('saves a new description and displays the read-back value', async () => {
  const queue = vi.fn()
    .mockReturnValueOnce(of({description: 'Original'}))
    .mockReturnValueOnce(of({status: [{status: 'ok'}]}))
    .mockReturnValueOnce(of({description: 'Confirmed by device'}));
  const i18n = createTestI18n(en);
  const fixture = createTestPluginContext({device: {rci: {queue}}, i18n});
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

    const input = root.querySelector<HTMLInputElement>('input');

    if (!input) {
      throw new Error('Missing input');
    }

    expect(input.value).toBe('Original');

    input.value = ' New ';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    flushSync();
    root.querySelector<HTMLButtonElement>('[data-testid="save"]')?.click();
    flushSync();
    expect(queue.mock.calls).toEqual([
      [{path: 'show.version'}],
      [{path: 'system.description', data: 'New'}],
      [{path: 'show.version'}],
    ]);
    expect(input.value).toBe('Confirmed by device');
    expect(fixture.toastCalls).toEqual([
      {type: 'success', message: en.status.saved, options: {key: 'saved'}, handleId: 1},
    ]);
  } finally {
    await unmount(app);
    fixture.unmount();
    root.remove();
  }
});
