import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {parseMockOptions} from './mock/mock-options';
import {createMwsMapInstance} from './mws-map-instance';
import {MockClientZonesStore} from './mock/mock-client-zones.store';
import {MockWlanConfigStore} from './mock/mock-wlan-config.store';
import {MwsMockDataService} from './services/mws-mock-data.service';

export function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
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
