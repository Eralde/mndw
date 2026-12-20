import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';

export function createInstance(_container: HTMLElement, context: PluginContext): PluginInstance {
  const unsubscribeLocale = bindLocale(context.i18n, () => {
    if (context.kind === 'widget') {
      context.setTileTitle(context.i18n.t('title'));
    }
  });

  return {
    unmount(): Promise<void> {
      unsubscribeLocale();

      return Promise.resolve();
    },
  };
}
