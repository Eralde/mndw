import {FALLBACK_DEVICE_INFO, FALLBACK_HOST_INFO} from '../constants.js';
import {
  type PluginContextHandle,
  type PluginContextServices,
  type TileContextHost,
  createPluginContext,
} from '../runtime/plugin-context.js';
import {type LoadedPlugin, type PluginRegistry} from '../runtime/plugin-registry.js';
import {appState} from '../state/app.svelte.js';
import type {HostInfo} from '../runtime/device-info-context.js';

/**
 * Builds a plugin context for a dashboard widget instance. Resolves host info from the
 * explicit argument, then the fetched {@link appState.hostInfo}, then the host fallback,
 * then delegates to {@link createPluginContext} using the plugin's canonical
 * list `entry` (the daemon is authoritative for the backend descriptor).
 */
export function createWidgetContext(
  pluginContextServices: PluginContextServices,
  registry: Pick<PluginRegistry, 'get'>,
  pluginName: string,
  instanceId: string,
  hostInfo?: HostInfo,
  setTileTitle?: (title: string) => void,
  tile?: TileContextHost,
  pluginOverride?: LoadedPlugin,
): PluginContextHandle {
  const effectiveHostInfo = hostInfo ?? appState.hostInfo ?? FALLBACK_HOST_INFO;
  const effectiveDeviceInfo = appState.deviceInfo ?? FALLBACK_DEVICE_INFO;
  const plugin = pluginOverride ?? registry.get(pluginName);

  if (!plugin) {
    throw new Error(`No loaded plugin "${pluginName}"`);
  }

  return createPluginContext({
    entry: plugin.entry,
    kind: 'widget',
    instanceId,
    hostInfo: effectiveHostInfo,
    deviceInfo: effectiveDeviceInfo,
    setTileTitle,
    ...(tile === undefined ? {} : {tile}),
    catalogCell: plugin.catalog,
    services: pluginContextServices,
  });
}
