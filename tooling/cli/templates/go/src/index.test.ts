// @vitest-environment happy-dom

import {createTestBackend, testBackendErrors} from '@mndw/sdk/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {createInstance} from './index.js';
import {makeStubContext, unmountStubContexts} from './test-helpers.js';

afterEach(unmountStubContexts);

describe('generated frontend', () => {
  it('calls hello and renders the typed message after a button click', async () => {
    const backend = createTestBackend({hello: {message: 'hello'}});
    const container = document.createElement('div');
    const instance = createInstance(container, makeStubContext({backend}));

    container.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(backend.calls).toEqual([{kind: 'call', id: 'hello', options: {as: 'json'}}]);
      expect(container.querySelector('[data-testid="backend-result"]')?.textContent).toBe(
        'status.backend-response: hello',
      );
    });

    instance.unmount();
  });

  it('renders a localized error when the backend request fails', async () => {
    const backend = createTestBackend({hello: testBackendErrors.unavailable('hello')});
    const container = document.createElement('div');
    const instance = createInstance(container, makeStubContext({backend}));

    container.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="backend-result"]')?.textContent).toBe('error.backend-unavailable');
    });

    instance.unmount();
  });

  it('renders the fallback when the fixture has no backend declaration', async () => {
    const container = document.createElement('div');
    const instance = createInstance(container, makeStubContext({backend: undefined}));

    expect(container.querySelector('[data-testid="backend-result"]')?.textContent).toBe('status.backend-response');
    container.querySelector('mndw-button')?.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="backend-result"]')?.textContent).toBe('error.backend-unavailable');
    });
    instance.unmount();
  });
});
