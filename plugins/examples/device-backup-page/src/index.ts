import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import BackupPage from './BackupPage.svelte';
import BackupTile from './tile/BackupTile.svelte';

export function createInstance(container: HTMLElement, context: PluginContext): PluginInstance {
  const app = context.kind === 'widget'
    ? mount(BackupTile, {
      target: container,
      props: {context},
    })
    : mount(BackupPage, {
      target: container,
      props: {context},
    });

  return {
    async unmount(): Promise<void> {
      await unmount(app);
    },
  };
}
