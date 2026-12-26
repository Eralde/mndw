import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import TracerouteWidget from './TracerouteWidget.svelte';

export function createInstance(container: HTMLElement, context: PluginContext): PluginInstance {
  if (context.kind !== 'widget') {
    throw new Error('traceroute-widget requires a widget context');
  }

  const app = mount(
    TracerouteWidget,
    {
      target: container,
      props: {context},
    },
  );

  return {
    async unmount(): Promise<void> {
      await unmount(app);
    },
  };
}
