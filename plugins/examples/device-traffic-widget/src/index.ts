import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import TrafficWidget from './components/TrafficWidget.svelte';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  const app = mount(TrafficWidget, {
    target: container,
    props: {ctx},
  });

  return {
    unmount() {
      void unmount(app);
    },
  };
}
