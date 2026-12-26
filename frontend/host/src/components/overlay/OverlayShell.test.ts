// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {mount, unmount} from 'svelte';
import OverlayHost from './OverlayHost.svelte';
import {
  type OverlayRuntime,
  createOverlayRuntime,
  createPluginOverlayService,
} from '../../services/overlay/overlay-manager.svelte.js';

interface Harness {
  root: HTMLElement;
  runtime: OverlayRuntime;
  dispose: () => void;
}

let harness: Harness | undefined;

function mountHost(): Harness {
  const runtime = createOverlayRuntime();
  const root = document.createElement('div');

  document.body.appendChild(root);

  const host = mount(OverlayHost, {target: root, props: {runtime}});

  harness = {
    root,
    runtime,
    dispose: () => {
      void unmount(host);
      root.remove();

      document.body.innerHTML = '';
    },
  };

  return harness;
}

function openModal(runtime: OverlayRuntime, showCloseButton: boolean) {
  const {service} = createPluginOverlayService('probe', 'probe:1', runtime);

  return service.open({
    kind: 'modal',
    title: 'Settings',
    showCloseButton,
    mount(target) {
      target.textContent = 'Overlay body';
    },
  });
}

afterEach(() => {
  harness?.dispose();

  harness = undefined;
});

describe('OverlayShell', () => {
  it('closes the overlay from its close control', async () => {
    const host = mountHost();
    const layer = openModal(host.runtime, true);

    await Promise.resolve();
    await Promise.resolve();

    const close = host.root.querySelector<HTMLButtonElement>('.mndw-overlay-dialog__close');

    expect(close).not.toBeNull();
    close?.click();

    await expect(layer.closed).resolves.toMatchObject({reason: 'action'});
    expect(host.root.querySelector('[role="dialog"]')).toBeNull();
  });

  it('renders no close control when the shell does not show one', async () => {
    const host = mountHost();
    const layer = openModal(host.runtime, false);

    await Promise.resolve();
    await Promise.resolve();

    expect(host.root.querySelector('[role="dialog"]')).not.toBeNull();
    expect(host.root.querySelector('.mndw-overlay-dialog__close')).toBeNull();

    layer.close();
    await layer.closed;
  });

  it('draws the scrollbar on the body and leaves the plugin mount target a plain element', async () => {
    const host = mountHost();
    const layer = openModal(host.runtime, false);

    await Promise.resolve();
    await Promise.resolve();

    const body = host.root.querySelector<HTMLElement>('.mndw-overlay-dialog__body');
    const target = body?.firstElementChild as HTMLElement | null;

    expect(body?.shadowRoot).not.toBeNull();
    expect(target?.textContent).toBe('Overlay body');
    expect(target?.shadowRoot).toBeNull();
    expect(() => target?.attachShadow({mode: 'open'})).not.toThrow();

    layer.close();
    await layer.closed;
  });
});
