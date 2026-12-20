import type {PluginVersionMismatch} from './plugin-lock.js';

const pluginVersionWarnings = $state<Record<string, PluginVersionMismatch[]>>({});

export function clearPluginVersionWarnings(): void {
  for (const name of Object.keys(pluginVersionWarnings)) {
    delete pluginVersionWarnings[name];
  }
}

export function setPluginVersionWarnings(name: string, mismatches: PluginVersionMismatch[]): void {
  if (mismatches.length === 0) {
    delete pluginVersionWarnings[name];

    return;
  }

  pluginVersionWarnings[name] = [...mismatches];
}

export function getPluginVersionWarnings(name: string): PluginVersionMismatch[] {
  return pluginVersionWarnings[name] ?? [];
}
