import {
  type OverlayConfirmOptions,
  type PluginClients,
  type PluginContext,
  type Translator,
  domainService,
} from '@mndw/sdk';
import {createApp} from 'vue';
import ClientSettingsDialog from '../components/ClientSettingsDialog.vue';
import {NO_NODE_NAMES, type NodeNames, rememberedText} from '../components/remembered-link.js';
import type {ClientRecord} from './clients.js';

export interface ClientSettingsDialogOptions {
  clients: PluginClients;
  client: ClientRecord;
  translator: Translator;
  /** Names of the mesh nodes, for the node of a remembered connection. */
  nodeNames?: NodeNames;
  onClosed?: () => void;
}

export function openClientSettingsDialog(ctx: PluginContext, options: ClientSettingsDialogOptions): void {
  const {client, clients, translator} = options;
  const policies = domainService(ctx, 'policies') ?? null;
  const mac = client.mac;
  const lastLink = client.remembered === null
    ? null
    : rememberedText(translator, client.remembered, options.nodeNames ?? NO_NODE_NAMES);
  const toastKey = `client-settings-${mac}`;
  const notify = (tone: 'success' | 'warning' | 'error', message: string): void => {
    if (tone === 'success') {
      ctx.toast.success(message, {key: toastKey});
    } else if (tone === 'warning') {
      ctx.toast.warning(message, {key: toastKey});
    } else {
      ctx.toast.error(message, {key: toastKey});
    }
  };
  const session = ctx.overlay.open({
    kind: 'modal',
    title: translator.t('client-dialog.title'),
    width: 420,
    mount(target, layer, signal) {
      const app = createApp(
        ClientSettingsDialog,
        {
          client,
          lastLink,
          clients,
          policies,
          translator,
          confirm: (confirmOptions: OverlayConfirmOptions) => ctx.overlay.confirm(confirmOptions),
          notify,
          close: () => layer.close(undefined, 'action'),
          saved: () => {
            notify('success', translator.t('client-dialog.saved'));
            layer.close(undefined, 'action');
          },
          signal,
        },
      );

      app.mount(target);
      layer.setCleanup(() => app.unmount());
    },
  });

  session.onClose(() => {
    options.onClosed?.();
  });
}
