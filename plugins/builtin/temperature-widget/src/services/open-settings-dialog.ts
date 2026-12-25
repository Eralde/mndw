import type {PluginContext, Translator} from '@mndw/sdk';
import {createApp} from 'vue';
import SeriesSettings from '../components/SeriesSettings.vue';
import type {SeriesId} from '../series.js';

export interface SettingsDialogOptions {
  supported: readonly SeriesId[];
  hidden: readonly SeriesId[];
  onHiddenChange: (hidden: SeriesId[]) => void;
  translator: Translator;
}

export function openSettingsDialog(ctx: PluginContext, options: SettingsDialogOptions): void {
  ctx.overlay.open({
    kind: 'modal',
    title: options.translator.t('settings'),
    width: 280,
    closeOnOutsideClick: true,
    mount(target, layer) {
      const app = createApp(
        SeriesSettings,
        {
          supported: options.supported,
          hidden: options.hidden,
          onHiddenChange: options.onHiddenChange,
          translator: options.translator,
        },
      );

      app.mount(target);
      layer.setCleanup(() => app.unmount());
    },
  });
}
