import type {WidgetSize} from '../dashboard/widget-size.js';
import type {PluginLoadState} from './plugin-load-state.svelte.js';
import type {PluginListEntry} from './plugin-types.js';

export function tileSizeOf(source: PluginListEntry | PluginLoadState): WidgetSize | undefined {
  if ('status' in source) {
    return source.size;
  }

  if (source.type === 'widget') {
    return source.size;
  }

  return source.widget?.size;
}

export function hasTile(source: PluginListEntry | PluginLoadState): boolean {
  return tileSizeOf(source) !== undefined;
}
