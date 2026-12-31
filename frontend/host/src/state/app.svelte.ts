import type {DeviceInfoData, MndwThemeName} from '@mndw/sdk';
import {SvelteSet} from 'svelte/reactivity';
import type {HostInfo} from '../runtime/device-info-context.js';
import {mobileMediaQuery} from '../layout/breakpoint.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';

interface AppState {
  /** True once the device session is confirmed valid. */
  authenticated: boolean;
  /** True once the authenticated shell is built (host info fetched, router created). */
  ready: boolean;
  /** True while the current authenticated initialization is still building the shell. */
  authInitInFlight: boolean;
  /** Remount key for authenticated content after the plugin registry is rebuilt. */
  pluginLoadRevision: number;
  /** Remount key for the alert banner; bumped when a retry fails again so the failure is re-announced. */
  pluginLoadFailureSeq: number;
  hostInfo: HostInfo | null;
  deviceInfo: DeviceInfoData | null;
  /** Host-translated error kind set when the plugin list can't be loaded. */
  pluginLoadError: 'list' | null;
  /**
   * Host-translated message shown on the login form after the authenticated initialization
   * started by a successful login fails. Written from the init-failure path because the
   * LoginPage instance that submitted the credentials is already unmounted by then.
   */
  loginError: string | null;
  /** Username to prefill after such a failure; the password is never kept. */
  loginUsername: string;
  mobileSidebarOpen: boolean;
  desktopSidebarCollapsed: boolean;
  theme: MndwThemeName;
  locale: string;
  localeSwitchPending: boolean;
}

let authRunGeneration = 0;
let authRunController = new AbortController();

/** Starts current authenticated init run and invalidates results from older work. */
export function beginAuthRun(toast: Pick<ToastStore, 'setMuted'>, preservePluginLoadError = false): number {
  toast.setMuted(false);
  authRunController.abort();

  authRunController = new AbortController();
  authRunGeneration += 1;

  if (!preservePluginLoadError) {
    appState.pluginLoadError = null;
  }

  appState.authInitInFlight = true;

  return authRunGeneration;
}

export function getAuthRunGeneration(): number {
  return authRunGeneration;
}

export function getAuthRunSignal(): AbortSignal {
  return authRunController.signal;
}

export function finishAuthRun(generation: number): void {
  if (generation === authRunGeneration) {
    appState.authInitInFlight = false;
  }
}

export const appState: AppState = $state({
  authenticated: false,
  ready: false,
  authInitInFlight: false,
  pluginLoadRevision: 0,
  pluginLoadFailureSeq: 0,
  hostInfo: null,
  deviceInfo: null,
  pluginLoadError: null,
  loginError: null,
  loginUsername: '',
  mobileSidebarOpen: false,
  desktopSidebarCollapsed: false,
  theme: 'dark',
  locale: 'en',
  localeSwitchPending: false,
});

export function toggleSidebar(): void {
  if (mobileMediaQuery().matches) {
    appState.mobileSidebarOpen = !appState.mobileSidebarOpen;
  } else {
    appState.desktopSidebarCollapsed = !appState.desktopSidebarCollapsed;
  }
}

const resetListeners = new SvelteSet<() => void>();

/** Runs `listener` on every reset to login, so session state kept outside `appState` can be forgotten. */
export function onResetToLogin(listener: () => void): () => void {
  resetListeners.add(listener);

  return () => {
    resetListeners.delete(listener);
  };
}

/** Resets app to login and invalidates the prior session's authenticated work. */
export function resetToLogin(toast: Pick<ToastStore, 'setMuted'>): void {
  toast.setMuted(true);

  for (const listener of resetListeners) {
    listener();
  }

  authRunGeneration += 1;

  authRunController.abort();

  authRunController = new AbortController();
  appState.authenticated = false;
  appState.ready = false;
  appState.mobileSidebarOpen = false;
  appState.authInitInFlight = false;
  appState.pluginLoadError = null;
  appState.loginError = null;
  appState.loginUsername = '';
  appState.pluginLoadFailureSeq = 0;
  appState.hostInfo = null;
  appState.deviceInfo = null;
}
