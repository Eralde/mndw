import type {DeviceInfoData} from '@mndw/sdk';

export const STORAGE_PREFIX = 'mndw';
export const PLUGIN_STORAGE_PREFIX = `${STORAGE_PREFIX}:plugin`;

export const SUPPORTED_LOCALES = ['en', 'ru'] as const;

export const API_TIMEOUT_MS = 5000;

/** Grace period before the page host shows a loading indicator (no flash for fast plugins). */
export const PAGE_PLUGIN_LOADING_DELAY_MS = 300;
/** Deadline after which a pending page createInstance is reported as slow. */
export const PAGE_PLUGIN_SLOW_TIMEOUT_MS = 10_000;

export const MGMT_MUTATION_TIMEOUT_MS = 60000;
/**
 * A delete can take about 58 seconds in the worst case: the wait for exec calls (34 s) and the plugin's removal script
 * (24 s); a hosted backend's stop (29 s) overlaps the exec wait. Process reap and file removal come on top.
 */
export const MGMT_DELETE_TIMEOUT_MS = 120000;
/** Install wait before the daemon has reported its opkg timeout: that timeout (180 s) plus the margin. */
export const MGMT_INSTALL_TIMEOUT_MS = 240000;
/** How much longer than the daemon's opkg timeout an install request waits, so the daemon's answer arrives first. */
export const MGMT_INSTALL_MARGIN_MS = 60000;
export const MGMT_LIST_TIMEOUT_MS = 15_000;
/** A save of plugin data: the device may need to write a file on slow flash. */
export const MGMT_STORAGE_WRITE_TIMEOUT_MS = 10_000;

/**
 * UI-session host info handed to a plugin context when neither an explicit
 * value nor fetched `appState.hostInfo` is available. Global `appState.hostInfo` stays nullable
 * so failure/logout remains distinguishable; only plugin-facing contexts
 * substitute this fallback.
 */
export const FALLBACK_HOST_INFO = Object.freeze(
  {
    theme: 'dark',
    // Defensive value only; initLocale commits browser locale before runtime contexts exist.
    locale: 'en',
  } as const,
);

export const FALLBACK_DEVICE_INFO: DeviceInfoData = Object.freeze({
  deviceName: 'Unknown',
  vendor: 'Unknown',
  manufacturer: 'Unknown',
  model: 'Unknown',
  series: 'Unknown',
  region: 'Unknown',
  hwId: 'Unknown',
  hwVersion: 'Unknown',
  firmwareVersion: 'Unknown',
  firmwareRelease: 'Unknown',
  features: Object.freeze([]),
  components: Object.freeze([]),
  switchports: Object.freeze({
    list: Object.freeze([]),
    layout: Object.freeze([]),
    hasPortStats: false,
  }),
  usb: Object.freeze({ports: Object.freeze([])}),
});

/** Daemon management endpoint the runtime loads the plugin list from */
export const MGMT_LIST_URL = '/api/mgmt/list';
export const MGMT_CAPABILITY_URL = '/api/mgmt/capability';
export const MGMT_UPLOAD_URL = '/api/mgmt/upload';
export const MGMT_APPROVE_URL = '/api/mgmt/approve';
export const MGMT_DENY_URL = '/api/mgmt/deny';
export const MGMT_ENABLE_URL = '/api/mgmt/enable';
export const MGMT_DISABLE_URL = '/api/mgmt/disable';
export const MGMT_DELETE_URL = '/api/mgmt/delete';
export const MGMT_DELETE_PACKAGES_URL = '/api/mgmt/delete-packages';
export const MGMT_RESTART_URL = '/api/mgmt/restart';
export const MGMT_RUNTIME_URL = '/api/mgmt/runtime';
export const MGMT_PALETTE_URL = '/api/mgmt/palette';
export const MGMT_MENU_URL = '/api/mgmt/menu';
export const MGMT_MENU_ICONS_URL = '/api/mgmt/menu/icons';
export const MGMT_PLUGIN_STORAGE_URL = '/api/mgmt/plugin-storage';
export const MGMT_DEVICE_HARDWARE_URL = '/api/mgmt/device-hardware';
export const MGMT_TELEMETRY_URL = '/api/mgmt/telemetry';
export const MGMT_HISTORY_URL = '/api/mgmt/history';

export const OPKG_LIST_URL = '/api/mgmt/opkg/list';
export const OPKG_INSTALL_URL = '/api/mgmt/opkg/install';
export const OPKG_REMOVE_URL = '/api/mgmt/opkg/remove';
export const OPKG_UPDATE_URL = '/api/mgmt/opkg/update';
export const OPKG_UPGRADE_URL = '/api/mgmt/opkg/upgrade';
export const OPKG_INFO_URL = '/api/mgmt/opkg/info';
export const SELF_UPDATE_STATUS_URL = '/api/mgmt/self-update/status';
export const SELF_UPDATE_CHECK_URL = '/api/mgmt/self-update/check';
export const SELF_UPDATE_APPLY_URL = '/api/mgmt/self-update/apply';
export const SELF_UPDATE_REVERT_URL = '/api/mgmt/self-update/revert';
export const CLIENT_LINKS_URL = '/api/mndw/client-links';
export const SERVICE_LIST_URL = '/api/mgmt/service/list';
export const SERVICE_STATUS_URL = '/api/mgmt/service/status';
export const SERVICE_START_URL = '/api/mgmt/service/start';
export const SERVICE_STOP_URL = '/api/mgmt/service/stop';
export const SERVICE_RESTART_URL = '/api/mgmt/service/restart';
export const SERVICE_SET_ENABLED_URL = '/api/mgmt/service/set-enabled';

/** URL prefixes plugin assets are served from, by source */
export const PLUGIN_SOURCE_PATHS = {
  builtin: '/plugins/',
  user: '/user-plugins/',
} as const;
