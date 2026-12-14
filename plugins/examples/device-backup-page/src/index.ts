import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import BackupPage from './BackupPage.svelte';

export function createInstance(container: HTMLElement, context: PluginContext): PluginInstance {
  if (context.kind !== 'page') {
    throw new Error('device-backup-page requires a page context');
  }

  const app = mount(BackupPage, {
    target: container,
    props: {context},
  });

  return {
    async unmount(): Promise<void> {
      await unmount(app);
    },
  };
}
