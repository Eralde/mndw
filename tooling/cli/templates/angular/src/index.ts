// Zone.js patches async APIs so Angular runs change detection after backend responses.
import 'zone.js';
// Registers the JIT compiler used by the standalone component's decorator and template.
import '@angular/compiler';
import {reflectComponentType} from '@angular/core';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {createAngularPluginInstance, provideTranslator} from '@mndw/sdk/angular';
import {bindLocale} from '@mndw/sdk/bind-locale';

import {AppComponent, PLUGIN_CONTEXT} from './app.component';

export async function createInstance(el: HTMLElement, ctx: PluginContext): Promise<PluginInstance> {
  const instance = await createAngularPluginInstance(el, {
    rootComponent: AppComponent,
    providers: [provideTranslator(ctx.i18n), {provide: PLUGIN_CONTEXT, useValue: ctx}],
    configure: ({component}) => {
      // configure runs after createComponent and before attachView, so the first
      // render already has the host-provided device name. JIT does not list signal
      // inputs, so set it only when Angular reports the input; otherwise it logs NG0303.
      if (
        reflectComponentType(component.componentType)?.inputs.some(({templateName}) => templateName === 'deviceName')
      ) {
        component.setInput('deviceName', ctx.device.info.deviceName);
      }
    },
  });
  const unsubscribeLocale = bindLocale(ctx.i18n, () => {
    if (ctx.kind === 'widget') {
      ctx.tile.setTitle(ctx.i18n.t('plugin.title'));
    }
  });

  return {
    async unmount(): Promise<void> {
      unsubscribeLocale();
      await instance.unmount();
    },
  };
}
