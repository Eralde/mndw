import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import App from './App.svelte';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  const app = mount(
    App,
    {
      target: container,
      props: {ctx},
    },
  );
  const unsubscribeLocale = bindLocale(
    ctx.i18n,
    () => {
      if (ctx.kind === 'widget') {
        ctx.tile.setTitle(ctx.i18n.t('title'));
      }
    },
  );

  return {
    unmount(): void {
      unsubscribeLocale();
      void unmount(app);
    },
  };
}
