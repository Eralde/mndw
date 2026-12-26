import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import EventLogger from './EventLogger.svelte';

export function createInstance(container: HTMLElement, context: PluginContext): PluginInstance {
  if (context.kind !== 'widget') {
    throw new TypeError('Event logger requires a widget context.');
  }

  const app = mount(
    EventLogger,
    {
      target: container,
      props: {events: context.events, i18n: context.i18n, storage: context.storage.instance, tile: context.tile},
    },
  );
  const unsubscribeLocale = bindLocale(
    context.i18n,
    () => {
      context.tile.setTitle(context.i18n.t('title'));
    },
  );

  return {
    async unmount(): Promise<void> {
      unsubscribeLocale();
      await unmount(app);
    },
  };
}
