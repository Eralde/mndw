import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {mountEchoWidget} from './backend-echo.js';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  const widget = mountEchoWidget(container, ctx);

  return {
    unmount(): void {
      widget.unmount();
    },
  };
}
