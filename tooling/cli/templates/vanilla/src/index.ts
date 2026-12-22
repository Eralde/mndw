import type {PluginContext, PluginInstance} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';

import './index.css';

export function createInstance(container: HTMLElement, ctx: PluginContext): PluginInstance {
  const root = document.createElement(ctx.kind === 'page' ? 'section' : 'div');

  root.className = '__MNDW_NAME__';

  if (ctx.kind === 'page') {
    root.setAttribute('aria-labelledby', 'plugin-title');
  }

  const title = ctx.kind === 'page' ? document.createElement('h1') : null;

  if (title !== null) {
    title.id = 'plugin-title';
    title.className = 'mndw-__MNDW_NAME____title';
    root.append(title);
  }

  const device = document.createElement('p');

  device.className = 'mndw-__MNDW_NAME____device';
  device.append('Device: ');

  const deviceName = document.createElement('span');

  deviceName.className = 'mndw-__MNDW_NAME____device-name';
  device.append(deviceName);
  root.append(device);
  // __MNDW_BACKEND_ONLY_START__
  const button = document.createElement('mndw-button');

  button.className = 'mndw-__MNDW_NAME____button';
  button.setAttribute('variant', 'primary');
  button.setAttribute('type', 'button');

  const result = document.createElement('p');

  result.className = 'mndw-__MNDW_NAME____result';
  result.setAttribute('data-testid', 'backend-result');
  root.append(button, result);
  // __MNDW_BACKEND_ONLY_END__
  container.replaceChildren(root);

  // __MNDW_BACKEND_ONLY_START__
  let backendMessage: string | undefined;
  let backendError = false;
  let mounted = true;
  // __MNDW_BACKEND_ONLY_END__

  const render = (): void => {
    if (title !== null) {
      title.textContent = ctx.i18n.t('plugin.title');
    }

    if (ctx.kind === 'widget') {
      ctx.tile.setTitle(ctx.i18n.t('plugin.title'));
    }

    deviceName.textContent = ctx.device.info.deviceName;
    // __MNDW_BACKEND_ONLY_START__
    button.textContent = ctx.i18n.t('action.call-backend');

    if (backendError) {
      result.textContent = ctx.i18n.t('error.backend-unavailable');
    } else if (backendMessage !== undefined) {
      result.textContent = `${ctx.i18n.t('status.backend-response')}: ${backendMessage}`;
    } else {
      result.textContent = ctx.i18n.t('status.backend-response');
    }
    // __MNDW_BACKEND_ONLY_END__
  };

  // __MNDW_BACKEND_ONLY_START__
  const load = async (): Promise<void> => {
    try {
      const response = await ctx.backend.call<{message: string}>('hello', {as: 'json'});
      backendMessage = response.message;
      backendError = false;
    } catch {
      backendMessage = undefined;
      backendError = true;
    }

    if (mounted) {
      render();
    }
  };

  const onClick = (): void => {
    void load();
  };

  button.addEventListener('click', onClick);
  // __MNDW_BACKEND_ONLY_END__
  const teardown = bindLocale(ctx.i18n, render);

  return {
    unmount() {
      // __MNDW_BACKEND_ONLY_START__
      mounted = false;
      // __MNDW_BACKEND_ONLY_END__
      teardown();
      // __MNDW_BACKEND_ONLY_START__
      button.removeEventListener('click', onClick);
      // __MNDW_BACKEND_ONLY_END__

      container.replaceChildren();
    },
  };
}
