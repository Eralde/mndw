import type {PluginListEntry} from '../../../runtime/plugin-types.js';

/**
 * Whether the plugin brings a backend. The daemon sends a review for every declared backend and none for a plugin
 * without one; the runtime and the route map say the same for a list entry that carries no review.
 */
export function pluginHasBackend(entry: PluginListEntry): boolean {
  return entry.review !== undefined
    || entry.backend.runtime !== undefined
    || Object.keys(entry.backend.routes ?? {}).length > 0;
}
