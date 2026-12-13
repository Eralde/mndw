import type {PluginContext, PluginInstance} from '@mndw/sdk';

// Placeholder: the page itself comes with the next step. The backend's routes
// are declared in manifest.json and already work.
export function createInstance(el: HTMLElement, _ctx: PluginContext): PluginInstance {
  el.textContent = 'Backup';

  return {
    unmount(): void {},
  };
}
