import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {createMwsMapInstance} from './mws-map-instance';
import {createMwsSummaryWidgetInstance} from './mws-summary-widget-instance';

export function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  if (ctx.kind === 'widget') {
    return createMwsSummaryWidgetInstance(el, ctx);
  }

  return createMwsMapInstance(el, ctx);
}
