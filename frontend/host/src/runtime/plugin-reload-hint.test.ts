// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {ToastStore} from '../services/toast/toast.svelte.js';
import {dismissPluginReloadHint, showPluginReloadHint} from './plugin-reload-hint.js';

describe('plugin reload hint', () => {
  it('shows one sticky toast with a reload action and removes it again', () => {
    const toast = new ToastStore();

    showPluginReloadHint(toast);
    showPluginReloadHint(toast);

    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]).toMatchObject({duration: 0, action: {label: expect.any(String)}});

    dismissPluginReloadHint(toast);

    expect(toast.toasts).toHaveLength(0);
  });

  it('reloads the page from the action', () => {
    const reload = vi.fn();
    const toast = new ToastStore();

    vi.stubGlobal('window', {location: {reload}});

    try {
      showPluginReloadHint(toast);
      void toast.toasts[0]?.action?.onAction();

      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
