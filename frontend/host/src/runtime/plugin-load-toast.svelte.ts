import {hostT} from '../services/host-i18n.svelte.js';
import {getPluginManifestPresentation} from '../services/plugin-catalog.service.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';
import {appState} from '../state/app.svelte.js';
import {getPluginLoadStates} from './plugin-load-state.svelte.js';

type RetryPlugin = (name: string) => Promise<boolean>;
type IsCurrent = () => boolean;

const PLUGIN_LOAD_TOAST_KEY = 'plugin-load';

let toastOwnerGeneration = 0;
let activeRetryCount = 0;
let batchRetrying = false;
let retryOccurred = false;

function isRetryBusy(): boolean {
  return batchRetrying || activeRetryCount > 0;
}

function failedPlugins(): {name: string; label: string}[] {
  return Object.entries(getPluginLoadStates())
    .filter(([, state]) => state.runnable && state.status === 'failed')
    .map(([name, state]) => ({
      name,
      label: getPluginManifestPresentation(state, state.catalog, appState.locale).label,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.name.localeCompare(b.name));
}

function failureMessage(names: string[]): string {
  const states = getPluginLoadStates();
  const labels = names.map((name) => {
    const state = states[name];

    return {
      name,
      label: state === undefined
        ? name
        : getPluginManifestPresentation(state, state.catalog, appState.locale).label,
    };
  });
  const displayNames = labels
    .sort((a, b) => a.label.localeCompare(b.label) || a.name.localeCompare(b.name))
    .map(({label}) => label)
    .join(', ');

  return hostT('plugin-load.failed', {names: displayNames});
}

function showFailureToast(
  toast: ToastStore,
  message: () => string,
  retryPlugin: RetryPlugin,
  isCurrent: IsCurrent,
): void {
  toast.error(
    message(),
    {
      key: PLUGIN_LOAD_TOAST_KEY,
      getMessage: message,
      action: {
        label: hostT('common.retry'),
        getLabel: () => hostT('common.retry'),
        busy: isRetryBusy(),
        onAction: () => retryFailedPlugins(toast, retryPlugin, isCurrent),
      },
    },
  );
}

async function retryFailedPlugins(toast: ToastStore, retryPlugin: RetryPlugin, isCurrent: IsCurrent): Promise<void> {
  if (!isCurrent() || batchRetrying) {
    return;
  }

  batchRetrying = true;
  retryOccurred = true;

  syncPluginLoadFailureToast(toast, retryPlugin, isCurrent);

  const names = failedPlugins().map(({name}) => name);

  await Promise.all(names.map(async (name) => {
    try {
      await retryPlugin(name);
    } catch (error) {
      console.error(`[mndw] Plugin retry failed for "${name}":`, error);
    }
  }));

  if (!isCurrent()) {
    return;
  }

  batchRetrying = false;

  syncPluginLoadFailureToast(toast, retryPlugin, isCurrent);
}

export function syncPluginLoadFailureToast(toast: ToastStore, retryPlugin: RetryPlugin, isCurrent: IsCurrent): void {
  if (!isCurrent()) {
    return;
  }

  const failed = failedPlugins();

  if (failed.length > 0) {
    const failedNames = failed.map(({name}) => name);

    showFailureToast(toast, () => failureMessage(failedNames), retryPlugin, isCurrent);

    return;
  }

  if (isRetryBusy()) {
    const current = toast.toasts.find(({key}) => key === PLUGIN_LOAD_TOAST_KEY);

    if (current !== undefined) {
      showFailureToast(toast, () => current.message, retryPlugin, isCurrent);
    }

    return;
  }

  if (retryOccurred) {
    toast.success(
      hostT('plugin-load.loaded'),
      {
        key: PLUGIN_LOAD_TOAST_KEY,
        duration: 4000,
      },
    );

    retryOccurred = false;

    return;
  }

  toast.dismissKey(PLUGIN_LOAD_TOAST_KEY);
}

/** Starts retry tracking for manual page retries as well as the toast's batch action. */
export function beginPluginLoadRetry(toast: ToastStore, retryPlugin: RetryPlugin, isCurrent: IsCurrent): void {
  activeRetryCount += 1;
  retryOccurred = true;

  syncPluginLoadFailureToast(toast, retryPlugin, isCurrent);
}

/** Ends one retry after its load state has been updated. */
export function finishPluginLoadRetry(toast: ToastStore, retryPlugin: RetryPlugin, isCurrent: IsCurrent): void {
  activeRetryCount = Math.max(0, activeRetryCount - 1);

  syncPluginLoadFailureToast(toast, retryPlugin, isCurrent);
}

/** Clears prior notification state and returns ownership token for the next load run. */
export function resetPluginLoadFailureToast(toast: ToastStore): number {
  toastOwnerGeneration += 1;
  activeRetryCount = 0;
  batchRetrying = false;
  retryOccurred = false;

  toast.dismissKey(PLUGIN_LOAD_TOAST_KEY);

  return toastOwnerGeneration;
}

/** Dismisses a run's notification only while that run still owns the keyed toast. */
export function dismissPluginLoadFailureToast(toast: ToastStore, ownerGeneration: number): void {
  if (ownerGeneration !== toastOwnerGeneration) {
    return;
  }

  activeRetryCount = 0;
  batchRetrying = false;
  retryOccurred = false;

  toast.dismissKey(PLUGIN_LOAD_TOAST_KEY);
}
