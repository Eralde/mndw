import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import PingWidget from './PingWidget.svelte';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  const app = mount(PingWidget, {
    target: container,
    props: {ctx},
  });

  return {
    unmount(): void {
      void unmount(app);
    },
  };
}
