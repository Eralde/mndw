import {hostT} from '../services/host-i18n.svelte.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';
import {listedPluginLabel, olderBuildNames} from './plugin-build.js';
import type {LoadedPlugin} from './plugin-registry.js';

const PLUGIN_RELOAD_TOAST_KEY = 'plugin-reload';

/** The one text that asks for a reload after an update; the toast and the page of a plugin both show it. */
export function pluginReloadHintText(labels: readonly string[]): string {
  return labels.length === 1
    ? hostT('plugin-reload-hint.one', {label: labels[0]})
    : hostT('plugin-reload-hint.many', {labels: labels.join(', ')});
}

export function reloadHostPage(): void {
  window.location.reload();
}

/**
 * Sticky, so a tab left in the background still shows it when the operator comes back. `getLabels` runs on every
 * render, so the names follow the language of the page.
 */
export function showPluginReloadHint(toast: ToastStore, getLabels: () => readonly string[]): void {
  toast.info(
    pluginReloadHintText(getLabels()),
    {
      key: PLUGIN_RELOAD_TOAST_KEY,
      getMessage: () => pluginReloadHintText(getLabels()),
      duration: 0,
      action: {
        label: hostT('plugin-reload-hint.reload'),
        getLabel: () => hostT('plugin-reload-hint.reload'),
        onAction: reloadHostPage,
      },
    },
  );
}

/** Asks for a reload and names the plugins that were updated: those whose loaded build is older than the installed one. */
export function showOlderBuildsHint(
  toast: ToastStore,
  getLoaded: (name: string) => LoadedPlugin | undefined,
  getLocale: () => string,
): void {
  // The set is fixed now; the language of each name is looked up on every render.
  const names = olderBuildNames(getLoaded);

  showPluginReloadHint(toast, () => names.map((name) => listedPluginLabel(name, getLocale())));
}

export function dismissPluginReloadHint(toast: ToastStore): void {
  toast.dismissKey(PLUGIN_RELOAD_TOAST_KEY);
}
