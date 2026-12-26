import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {createAngularPluginInstance, provideTranslator} from '@mndw/sdk/angular';
import {MwsApiService} from './api/mws-api.service';
import {MwsSummaryWidgetComponent} from './components/mws-summary-widget/mws-summary-widget.component';
import {
  MWS_WIDGET_CONTROLLER_NAME,
  MWS_WIDGET_HAS_COMPONENT,
  MwsSummaryWidgetService,
} from './services/mws-summary-widget.service';
import {DEVICE_CLIENTS, HOST_NAVIGATION, RCI_MANAGER} from './tokens';

export function createMwsSummaryWidgetInstance(
  el: HTMLElement,
  ctx: Extract<PluginContext, {kind: 'widget'}>,
): Promise<PluginInstance> {
  const themeSubscription = ctx.appearance.theme$.subscribe((theme) => {
    el.dataset.mndwTheme = theme;
  });

  el.dataset.mndwTheme = ctx.appearance.theme;

  return createAngularPluginInstance(
    el,
    {
      rootComponent: MwsSummaryWidgetComponent,
      providers: [
        {provide: RCI_MANAGER, useValue: ctx.device.rci},
        {provide: HOST_NAVIGATION, useValue: ctx.navigation},
        {provide: MWS_WIDGET_HAS_COMPONENT, useValue: ctx.device.info.hasComponent('mws')},
        {provide: MWS_WIDGET_CONTROLLER_NAME, useValue: ctx.device.info.deviceName},
        {provide: DEVICE_CLIENTS, useValue: ctx.device.domain.clients},
        MwsApiService,
        MwsSummaryWidgetService,
        provideTranslator(ctx.i18n),
      ],
      configure: ({component}) => {
        component.setInput('tile', ctx.tile);
      },
      onUnmount: () => {
        themeSubscription.unsubscribe();
      },
    },
  );
}
