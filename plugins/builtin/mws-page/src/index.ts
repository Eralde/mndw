import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {parseMockOptions} from './mock/mock-options';
import {createMwsMapInstance} from './mws-map-instance';
import {MockClientZonesStore} from './mock/mock-client-zones.store';
import {MockWlanConfigStore} from './mock/mock-wlan-config.store';
import {MwsMockDataService} from './services/mws-mock-data.service';
import {createMwsSummaryWidgetInstance} from './mws-summary-widget-instance';

export function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  if (ctx.kind === 'widget') {
    return createMwsSummaryWidgetInstance(el, ctx);
  }

  const mockOptions = parseMockOptions(el.ownerDocument.defaultView?.location.search ?? '');

  return createMwsMapInstance(
    el,
    ctx,
    mockOptions.mode === 'large'
      ? {
        dataService: MwsMockDataService,
        wlanConfigStore: MockWlanConfigStore,
        clientZonesStore: MockClientZonesStore,
        mockOptions,
      }
      : {mockOptions},
  );
}
