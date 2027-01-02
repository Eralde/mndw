import 'zone.js';
import {type Type, createComponent} from '@angular/core';
import {type PluginContext, type PluginInstance, domainService} from '@mndw/sdk';
import {createAngularPluginInstance, provideTranslator} from '@mndw/sdk/angular';
import {MwsApiService} from './api/mws-api.service';
import {AppComponent} from './app/app.component';
import {ExtraFeaturesBadgeComponent} from './app/extra-features-badge.component';
import {clientDetailsOf} from './client-details-source';
import {LiveMapNodeDetailsSource} from './node-details-source';
import {openClientDrawer} from './open-client-drawer';
import {openNodeDrawer} from './open-node-drawer';
import {MwsDataService} from './services/mws-data.service';
import {MwsdStatusService} from './services/mwsd-status.service';
import {MwsWriteService} from './services/mws-write.service';
import {ClientZonesStore} from './services/client-zones.store';
import {ExtraFeaturesBannerStore} from './services/extra-features-banner.store';
import {NodePositionStore} from './services/node-position.store';
import {ClientsViewStore} from './services/clients-view.store';
import {NodeTableColumnsStore} from './services/node-table-columns.store';
import {NodeLoadService} from './services/node-load.service';
import {ParentHistoryService} from './services/parent-history.service';
import {RssiThresholdsStore} from './services/rssi-thresholds.store';
import {LoadThresholdsStore} from './services/load-thresholds.store';
import {WlanConfigStore} from './services/wlan-config.store';
import {
  DEVICE_CLIENTS,
  DEVICE_INFO,
  DEVICE_INTERFACES,
  DEVICE_MWS,
  DEVICE_POLICIES,
  HOST_NAVIGATION,
  MWSD_BACKEND,
  MWS_MOCK_OPTIONS,
  MWS_PAGE_ROUTE,
  MWS_RENAME_API,
  type MwsMockOptions,
  OVERLAY,
  PLUGIN_STORAGE,
  PLUGIN_TIMERS,
  PLUGIN_TOASTS,
  RCI_MANAGER,
  SHARED_PLUGIN_STORAGE,
  THEME$,
} from './tokens';

export interface MwsInstanceOptions {
  readonly dataService?: Type<MwsDataService>;
  readonly wlanConfigStore?: Type<WlanConfigStore>;
  readonly clientZonesStore?: Type<ClientZonesStore>;
  readonly mockOptions?: MwsMockOptions;
}

export function createMwsMapInstance(
  el: HTMLElement,
  ctx: PluginContext,
  options: MwsInstanceOptions = {},
): Promise<PluginInstance> {
  let positions: NodePositionStore | null = null;
  let columns: NodeTableColumnsStore | null = null;
  let rssiThresholds: RssiThresholdsStore | null = null;
  let loadThresholds: LoadThresholdsStore | null = null;
  let badgeHostElement: HTMLElement | null = null;
  const themeSubscription = ctx.appearance.theme$.subscribe((theme) => {
    el.dataset.mndwTheme = theme;
  });
  const dataServiceProvider = options.dataService === undefined
    ? MwsDataService
    : {provide: MwsDataService, useClass: options.dataService};
  const mockOptionsProvider = options.mockOptions === undefined
    ? []
    : [{provide: MWS_MOCK_OPTIONS, useValue: options.mockOptions}];

  el.dataset.mndwTheme = ctx.appearance.theme;

  const setLocaleLabel = (): void => {
    const title = ctx.i18n.t('title');

    el.setAttribute('aria-label', title);

    if (ctx.kind === 'widget') {
      ctx.tile.setTitle(title);
    }
  };

  const localeSubscription = ctx.i18n.locale$.subscribe(setLocaleLabel);

  return createAngularPluginInstance(
    el,
    {
      rootComponent: AppComponent,
      providers: [
        {provide: RCI_MANAGER, useValue: ctx.device.rci},
        {provide: HOST_NAVIGATION, useValue: ctx.navigation},
        {provide: OVERLAY, useValue: ctx.overlay},
        {provide: DEVICE_INFO, useValue: ctx.device.info},
        {provide: DEVICE_CLIENTS, useValue: ctx.device.domain.clients},
        {provide: DEVICE_INTERFACES, useValue: ctx.device.interfaces},
        {provide: DEVICE_POLICIES, useValue: domainService(ctx, 'policies') ?? null},
        {provide: PLUGIN_TOASTS, useValue: ctx.toast},
        {provide: DEVICE_MWS, useValue: domainService(ctx, 'mws')},
        {provide: MWSD_BACKEND, useValue: ctx.backend},
        {provide: MWS_PAGE_ROUTE, useValue: ctx.kind === 'page' ? ctx.pageRoute : undefined},
        {provide: PLUGIN_STORAGE, useValue: ctx.storage.instance},
        {provide: PLUGIN_TIMERS, useValue: ctx.timers},
        {provide: SHARED_PLUGIN_STORAGE, useValue: ctx.storage.shared},
        ...mockOptionsProvider,
        {provide: THEME$, useValue: ctx.appearance.theme$},
        provideTranslator(ctx.i18n),
        MwsApiService,
        {provide: MWS_RENAME_API, useExisting: MwsApiService},
        MwsdStatusService,
        dataServiceProvider,
        MwsWriteService,
        ExtraFeaturesBannerStore,
        NodePositionStore,
        NodeTableColumnsStore,
        ClientsViewStore,
        RssiThresholdsStore,
        LoadThresholdsStore,
        options.wlanConfigStore === undefined
          ? WlanConfigStore
          : {provide: WlanConfigStore, useClass: options.wlanConfigStore},
        options.clientZonesStore === undefined
          ? ClientZonesStore
          : {provide: ClientZonesStore, useClass: options.clientZonesStore},
        NodeLoadService,
        ParentHistoryService,
      ],
      configure: ({appRef, injector, component}) => {
        const dataService = injector.get(MwsDataService);
        const detailsSource = new LiveMapNodeDetailsSource(dataService.snapshots$);
        const clientDetailsSource = clientDetailsOf(dataService);

        if (ctx.kind === 'page') {
          const hostElement = ctx.page.useHeaderSlot('after-title');

          badgeHostElement = hostElement;

          const badge = createComponent(
            ExtraFeaturesBadgeComponent,
            {
              hostElement,
              environmentInjector: injector,
            },
          );

          appRef.attachView(badge.hostView);
        }

        positions = injector.get(NodePositionStore);
        columns = injector.get(NodeTableColumnsStore);
        rssiThresholds = injector.get(RssiThresholdsStore);
        loadThresholds = injector.get(LoadThresholdsStore);
        void rssiThresholds.load();
        void loadThresholds.load();
        component.setInput(
          'openNodeDrawer',
          (nodeId: string, title: string, onClose: () => void) => {
            openNodeDrawer(ctx, appRef, detailsSource, nodeId, title, onClose);
          },
        );
        component.setInput(
          'openClientDrawer',
          (clientMac: string, title: string) => {
            openClientDrawer(ctx, appRef, clientDetailsSource, clientMac, title);
          },
        );
      },
      onUnmount: () => {
        badgeHostElement?.replaceChildren();

        badgeHostElement = null;

        themeSubscription.unsubscribe();
        localeSubscription.unsubscribe();
        ctx.overlay.closeAll();
        void positions?.flush();
        void columns?.flush();
        void rssiThresholds?.flush();
        void loadThresholds?.flush();
      },
    },
  );
}
