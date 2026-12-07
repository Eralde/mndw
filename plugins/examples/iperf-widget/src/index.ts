import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import IperfWidget from './IperfWidget.svelte';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  if (ctx.kind !== 'widget') {
    throw new Error('iperf-widget requires a widget context');
  }

  const app = mount(IperfWidget, {
    target: container,
    props: {ctx},
  });

  return {
    async unmount(): Promise<void> {
      await unmount(app);
    },
  };
}
