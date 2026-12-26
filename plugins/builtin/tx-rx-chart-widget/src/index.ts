import 'zone.js';
import '@angular/compiler';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {createAngularPluginInstance, provideTranslator} from '@mndw/sdk/angular';
import {createInterfaces} from '@mndw/sdk/interfaces';
import {AppComponent} from './app/app.component';
import {type SettingsDialogArgs, openSettingsDialog} from './open-settings-dialog';
import {PLUGIN_INTERFACES, PLUGIN_STORAGE, RCI_MANAGER} from './tokens';

export function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  return createAngularPluginInstance(
    el,
    {
      rootComponent: AppComponent,
      providers: [
        {provide: RCI_MANAGER, useValue: ctx.device.rci},
        {provide: PLUGIN_STORAGE, useValue: ctx.storage.instance},
        {provide: PLUGIN_INTERFACES, useValue: createInterfaces(ctx)},
        provideTranslator(ctx.i18n),
      ],
      configure: ({appRef, component}) => {
        component.setInput(
          'openSettings',
          (args: SettingsDialogArgs) => openSettingsDialog(ctx, appRef, args),
        );
        component.setInput('tile', ctx.kind === 'widget' ? ctx.tile : undefined);
      },
      onUnmount: () => ctx.overlay.closeAll(),
    },
  );
}
