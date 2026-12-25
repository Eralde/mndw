import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {mountTileSizeWidget} from './tile-size-widget.js';
import './index.css';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  if (ctx.kind !== 'widget') {
    throw new Error('tile-size-widget is a widget; it has no tile size on a page.');
  }

  const widget = mountTileSizeWidget(container, ctx);

  return {
    unmount(): void {
      widget.unmount();
    },
  };
}
