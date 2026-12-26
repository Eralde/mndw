import {hostT} from '../services/host-i18n.svelte.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';

const PLUGIN_RELOAD_TOAST_KEY = 'plugin-reload';

/** Sticky, so a tab left in the background still shows it when the operator comes back. */
export function showPluginReloadHint(toast: ToastStore): void {
  toast.info(
    hostT('plugin-reload-hint.message'),
    {
      key: PLUGIN_RELOAD_TOAST_KEY,
      getMessage: () => hostT('plugin-reload-hint.message'),
      duration: 0,
      action: {
        label: hostT('plugin-reload-hint.reload'),
        getLabel: () => hostT('plugin-reload-hint.reload'),
        onAction: () => window.location.reload(),
      },
    },
  );
}

export function dismissPluginReloadHint(toast: ToastStore): void {
  toast.dismissKey(PLUGIN_RELOAD_TOAST_KEY);
}
