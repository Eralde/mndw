// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {mount, unmount} from 'svelte';
import OverlayHost from './OverlayHost.svelte';
import {
  type OverlayRuntime,
  createOverlayRuntime,
  createPluginOverlayService,
} from '../../services/overlay/overlay-manager.svelte.js';

let testRuntime: OverlayRuntime;

function mountHost() {
  testRuntime = createOverlayRuntime();

  const root = document.createElement('div');

  document.body.appendChild(root);

  const host = mount(OverlayHost, {target: root, props: {runtime: testRuntime}});

  return {
    root,
    dispose: () => {
      void unmount(host);
      root.remove();

      document.body.innerHTML = '';
    },
  };
}

function createTestService(pluginName: string, instanceId: string) {
  return createPluginOverlayService(pluginName, instanceId, testRuntime);
}

async function nextAnimationFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function anchoredPopover() {
  const harness = mountHost();
  const anchor = document.createElement('button');

  document.body.appendChild(anchor);

  const {service} = createTestService('probe', 'probe:1');
  const layer = service.createLayer({kind: 'popover', anchor: {element: anchor}});

  layer.contentElement.textContent = 'Popover body';

  layer.setCleanup(() => {});
  layer.markReady();

  await Promise.resolve();
  await Promise.resolve();

  return {...harness, anchor, layer};
}

async function bottomDrawer() {
  const harness = mountHost();
  const {service} = createTestService('probe', 'probe:1');
  const layer = service.open({
    kind: 'drawer',
    placement: 'bottom',
    title: 'Interface',
    showCloseButton: true,
    width: '100%',
    height: '100%',
    className: 'mndw-ui-select-sheet',
    mount(target) {
      target.textContent = 'Sheet body';
    },
  });

  await Promise.resolve();
  await Promise.resolve();

  return {...harness, layer};
}

describe('OverlayHost', () => {
  it('renders modal overlays as full-width content-sized sheets on mobile', async () => {
    const originalWidth = window.innerWidth;

    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 720});

    try {
      const harness = mountHost();
      const {service} = createTestService('probe', 'probe:1');
      const layer = service.open({
        kind: 'modal',
        title: 'Settings',
        width: 240,
        height: 480,
        mount(target) {
          target.textContent = 'Modal body';
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      const positioner = harness.root.querySelector('.mndw-overlay-positioner');
      const dialog = harness.root.querySelector<HTMLElement>('[role="dialog"]');

      expect(positioner?.classList.contains('mndw-overlay-positioner--sheet')).toBe(true);
      expect(dialog?.classList.contains('mndw-overlay-dialog--sheet')).toBe(true);
      expect(dialog?.getAttribute('aria-modal')).toBe('true');
      expect(dialog?.getAttribute('style')).toContain('width: 100%');
      expect(dialog?.getAttribute('style')).toContain('height: auto');
      expect(dialog?.getAttribute('style')).toContain('max-height: 100dvh');

      layer.close();
      await layer.closed;
      harness.dispose();
    } finally {
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: originalWidth});
    }
  });

  it('keeps modal sizing and centered presentation above mobile breakpoint', async () => {
    const originalWidth = window.innerWidth;

    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 721});

    try {
      const harness = mountHost();
      const {service} = createTestService('probe', 'probe:1');
      const layer = service.open({
        kind: 'modal',
        title: 'Settings',
        width: 240,
        height: 480,
        mount() {},
      });

      await Promise.resolve();
      await Promise.resolve();

      const positioner = harness.root.querySelector('.mndw-overlay-positioner');
      const dialog = harness.root.querySelector<HTMLElement>('[role="dialog"]');

      expect(positioner?.classList.contains('mndw-overlay-positioner--sheet')).toBe(false);
      expect(dialog?.classList.contains('mndw-overlay-dialog--sheet')).toBe(false);
      expect(dialog?.getAttribute('style')).toContain('width: 240px');
      expect(dialog?.getAttribute('style')).toContain('height: 480px');

      layer.close();
      await layer.closed;
      harness.dispose();
    } finally {
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: originalWidth});
    }
  });

  it('renders right drawers as bottom sheets on mobile', async () => {
    const originalWidth = window.innerWidth;

    Object.defineProperty(window, 'innerWidth', {configurable: true, value: 720});

    try {
      const harness = mountHost();
      const {service} = createTestService('probe', 'probe:1');
      const layer = service.open({
        kind: 'drawer',
        placement: 'right',
        title: 'Details',
        width: 320,
        height: '100%',
        mount(target) {
          target.textContent = 'Drawer body';
        },
      });

      await Promise.resolve();
      await Promise.resolve();

      const positioner = harness.root.querySelector('.mndw-overlay-positioner');
      const dialog = harness.root.querySelector<HTMLElement>('[role="dialog"]');

      expect(positioner?.classList.contains('mndw-overlay-positioner--sheet')).toBe(true);
      expect(dialog?.classList.contains('mndw-overlay-dialog--sheet')).toBe(true);
      expect(dialog?.getAttribute('aria-modal')).toBe('true');
      expect(dialog?.getAttribute('style')).toContain('width: 100%');
      expect(dialog?.getAttribute('style')).toContain('height: auto');

      layer.close();
      await layer.closed;
      harness.dispose();
    } finally {
      Object.defineProperty(window, 'innerWidth', {configurable: true, value: originalWidth});
    }
  });

  it('renders host shell metadata for open() sessions', async () => {
    const harness = mountHost();
    const {service} = createTestService('demo', 'demo:1');

    service.open({
      kind: 'modal',
      title: 'Widget settings',
      mount(target, layer) {
        target.textContent = 'Dialog body';

        layer.setCleanup(() => {});
      },
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(harness.root.querySelector('[role="dialog"]')).not.toBeNull();
    expect(harness.root.textContent).toContain('Widget settings');
    expect(harness.root.textContent).toContain('Dialog body');

    harness.dispose();
  });

  it('renders shellless createLayer() content directly', async () => {
    const harness = mountHost();
    const {service} = createTestService('demo', 'demo:1');
    const anchor = document.createElement('button');

    document.body.appendChild(anchor);

    const layer = service.createLayer({kind: 'popover', anchor: {element: anchor}});

    layer.contentElement.textContent = 'Popover body';

    layer.setCleanup(() => {});
    layer.markReady();

    await Promise.resolve();
    await Promise.resolve();

    expect(harness.root.querySelector('[role="dialog"]')).toBeNull();
    expect(harness.root.textContent).toContain('Popover body');

    harness.dispose();
    anchor.remove();
  });

  it('keeps an unpositioned anchored popover transparent, inert to pointers, and focusable', async () => {
    const harness = mountHost();
    const anchor = document.createElement('button');

    document.body.appendChild(anchor);

    const {service} = createTestService('probe', 'probe:1');
    const layer = service.createLayer({kind: 'popover', anchor: {element: anchor}});

    const button = document.createElement('button');

    button.textContent = 'Focusable content';

    layer.contentElement.appendChild(button);
    layer.markReady();
    await Promise.resolve();
    await Promise.resolve();

    const positioner = harness.root.querySelector<HTMLElement>('.mndw-overlay-positioner');

    expect(harness.root.querySelector('[role="dialog"]')).toBeNull();
    expect(harness.root.querySelector('[aria-modal]')).toBeNull();
    expect(positioner?.classList.contains('mndw-overlay-positioner--unpositioned')).toBe(true);
    expect(positioner?.getAttribute('style')).toContain('opacity: 0');
    expect(positioner?.getAttribute('style')).toContain('pointer-events: none');
    expect(positioner?.getAttribute('style')).not.toContain('visibility: hidden');

    button.focus();

    expect(document.activeElement).toBe(button);

    layer.close();
    await layer.closed;
    anchor.remove();
    harness.dispose();
  });

  it('defers initial anchored placement until the first layout frame', async () => {
    const harness = mountHost();
    const anchor = document.createElement('button');

    document.body.appendChild(anchor);

    const {service} = createTestService('probe', 'probe:1');
    const layer = service.createLayer({kind: 'popover', anchor: {element: anchor}});

    layer.contentElement.textContent = 'Popover body';

    Object.defineProperty(
      layer.contentElement,
      'getBoundingClientRect',
      {
        configurable: true,
        value: () => ({top: 0, bottom: 50, left: 0, right: 100, width: 100, height: 50} as DOMRect),
      },
    );
    layer.markReady();
    await Promise.resolve();
    await Promise.resolve();

    const positioner = harness.root.querySelector<HTMLElement>('.mndw-overlay-positioner');

    expect(positioner?.getAttribute('style')).toContain('opacity: 0');
    expect(positioner?.getAttribute('style')).toContain('pointer-events: none');

    await nextAnimationFrame();

    expect(positioner?.getAttribute('style')).toContain('top:');
    expect(positioner?.classList.contains('mndw-overlay-positioner--unpositioned')).toBe(false);
    expect(positioner?.getAttribute('style')).not.toContain('opacity: 0');
    expect(positioner?.getAttribute('style')).not.toContain('pointer-events: none');

    layer.close();
    await layer.closed;
    anchor.remove();
    harness.dispose();
  });

  it('does not dismiss an anchored popover when its own anchor is clicked', async () => {
    const {anchor, layer, dispose} = await anchoredPopover();

    anchor.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, composed: true}));
    await Promise.resolve();
    await Promise.resolve();

    expect(layer.isOpen).toBe(true);

    dispose();
  });

  it('dismisses an anchored popover when something else is clicked', async () => {
    const {layer, dispose} = await anchoredPopover();
    const elsewhere = document.createElement('div');

    document.body.appendChild(elsewhere);
    elsewhere.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, composed: true}));

    await expect(layer.closed).resolves.toMatchObject({reason: 'outside-click'});
    expect(layer.isOpen).toBe(false);

    dispose();
  });

  it('renders a full-width bottom drawer with select sheet chrome', async () => {
    const {root, layer, dispose} = await bottomDrawer();
    const dialog = root.querySelector('[role="dialog"]');

    expect(dialog?.classList.contains('mndw-overlay-dialog--bottom')).toBe(true);
    expect(dialog?.classList.contains('mndw-ui-select-sheet')).toBe(true);
    expect(dialog?.getAttribute('style')).toContain('width: 100%');
    expect(dialog?.getAttribute('style')).toContain('height: 100%');
    expect(root.textContent).toContain('Interface');
    expect(root.textContent).toContain('Sheet body');
    expect(root.querySelector('[aria-label="Close"]')).not.toBeNull();

    layer.close();
    await layer.closed;
    dispose();
  });

  it('stretches the bottom drawer host wrapper to the viewport', async () => {
    const {root, layer, dispose} = await bottomDrawer();
    const wrapper = root.querySelector('.mndw-overlay-positioner--bottom > .mndw-overlay-layer');

    expect(wrapper).not.toBeNull();
    expect(wrapper && getComputedStyle(wrapper).height).toBe('100%');
    expect(wrapper && getComputedStyle(wrapper).display).toBe('flex');
    expect(wrapper && getComputedStyle(wrapper).justifyContent).toBe('flex-end');

    layer.close();
    await layer.closed;
    dispose();
  });

  it('closes a bottom drawer from the click of a tap that began on its backdrop, not from the press', async () => {
    const {root, layer, dispose} = await bottomDrawer();
    const backdrop = root.querySelector('.mndw-overlay-backdrop');

    if (!backdrop) {
      throw new Error('missing overlay backdrop');
    }

    backdrop.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, composed: true}));
    await Promise.resolve();

    expect(layer.isOpen).toBe(true);

    backdrop.dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true}));

    await expect(layer.closed).resolves.toMatchObject({reason: 'outside-click'});
    dispose();
  });

  it('does not close a drawer from a click on its backdrop that follows a press inside the window', async () => {
    const {root, layer, dispose} = await bottomDrawer();
    const backdrop = root.querySelector('.mndw-overlay-backdrop');
    const inside = root.querySelector('[role="dialog"]');

    if (!backdrop || !inside) {
      throw new Error('missing overlay parts');
    }

    backdrop.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, composed: true}));
    inside.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, composed: true}));
    backdrop.dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true}));
    await Promise.resolve();
    await Promise.resolve();

    expect(layer.isOpen).toBe(true);

    layer.close();
    await layer.closed;
    dispose();
  });

  it('keeps bottom drawer behavior flags enabled', async () => {
    const {layer, dispose} = await bottomDrawer();
    const [view] = testRuntime.store.layers;

    expect(view?.trapFocus).toBe(true);
    expect(view?.closeOnEscape).toBe(true);
    expect(view?.closeOnOutsideClick).toBe(true);
    expect(view?.lockScroll).toBe(true);

    layer.close();
    await layer.closed;
    dispose();
  });

  it('stacks a bottom drawer above a modal and restores nested scroll lock', async () => {
    const harness = mountHost();
    const {service} = createTestService('probe', 'probe:1');
    const modal = service.open({
      kind: 'modal',
      title: 'Settings',
      mount(target) {
        target.textContent = 'Modal body';
      },
    });

    await Promise.resolve();
    await Promise.resolve();

    const drawer = service.open({
      kind: 'drawer',
      placement: 'bottom',
      title: 'Interface',
      width: '100%',
      height: '100%',
      mount() {},
    });

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(testRuntime.store.layers).toHaveLength(2);
    expect(testRuntime.store.layers[1]?.kind).toBe('drawer');

    const overlayLayers = Array.from(harness.root.children).filter((element) =>
      element.classList.contains('mndw-overlay-layer')
    ) as HTMLElement[];

    expect(Number(overlayLayers[1].style.zIndex)).toBeGreaterThan(
      Number(overlayLayers[0].style.zIndex),
    );
    expect(document.body.style.overflow).toBe('hidden');

    const backdrops = harness.root.querySelectorAll('.mndw-overlay-backdrop');

    backdrops.item(1)?.dispatchEvent(new MouseEvent('pointerdown', {bubbles: true, composed: true}));
    backdrops.item(1)?.dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true}));
    await drawer.closed;
    expect(modal.isOpen).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');

    modal.close();
    await modal.closed;
    await Promise.resolve();
    await Promise.resolve();
    expect(document.body.style.overflow).toBe('');
    harness.dispose();
  });

  it('closes an open modal with Escape and reports the escape reason', async () => {
    const harness = mountHost();
    const {service} = createTestService('probe', 'probe:1');
    const layer = service.open({
      kind: 'modal',
      title: 'Settings',
      mount(target) {
        target.textContent = 'Modal body';
      },
    });

    await Promise.resolve();
    await Promise.resolve();

    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));

    await expect(layer.closed).resolves.toMatchObject({reason: 'escape'});
    expect(harness.root.querySelector('[role="dialog"]')).toBeNull();
    harness.dispose();
  });
});

describe('focus containment', () => {
  async function openModal(trapFocus?: boolean) {
    const harness = mountHost();
    const outside = document.createElement('button');

    outside.textContent = 'outside';

    document.body.appendChild(outside);
    outside.focus();

    const {service} = createTestService('probe', 'probe:1');
    const layer = service.open({
      kind: 'modal',
      title: 'Settings',
      showCloseButton: true,
      ...(trapFocus === undefined ? {} : {trapFocus}),
      mount(target) {
        const first = document.createElement('button');
        const last = document.createElement('button');

        first.className = 'first';
        last.className = 'last';

        target.append(first, last);
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    await nextAnimationFrame();
    await nextAnimationFrame();

    return {...harness, outside, layer};
  }

  it('focuses the first content control, not the shell close button, and keeps focus inside', async () => {
    const {outside, layer, dispose} = await openModal();

    try {
      const first = layer.contentElement.querySelector('.first');

      expect(document.activeElement).toBe(first);
      outside.focus();
      expect(document.activeElement).toBe(first);
    } finally {
      layer.close();
      dispose();
    }
  });

  it('falls back to the shell close button when content has no tabbables', async () => {
    const harness = mountHost();
    const {service} = createTestService('probe', 'probe:1');
    const layer = service.open({
      kind: 'modal',
      title: 'Empty',
      showCloseButton: true,
      mount(target) {
        target.textContent = 'read-only body';
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    await nextAnimationFrame();
    await nextAnimationFrame();

    try {
      expect(document.activeElement?.classList.contains('mndw-overlay-dialog__close')).toBe(true);
    } finally {
      layer.close();
      harness.dispose();
    }
  });

  it('restores focus to the opener after close (trap does not fight restoration)', async () => {
    const {outside, layer, dispose} = await openModal();

    try {
      layer.close();
      await layer.closed;
      expect(document.activeElement).toBe(outside);
    } finally {
      dispose();
    }
  });

  it('does not trap when trapFocus is false', async () => {
    const {outside, layer, dispose} = await openModal(false);

    try {
      outside.focus();
      expect(document.activeElement).toBe(outside);
    } finally {
      layer.close();
      dispose();
    }
  });

  it('lets a popover stacked above a modal take focus', async () => {
    const {layer, dispose} = await openModal();
    const anchor = layer.contentElement.querySelector<HTMLButtonElement>('.first');
    const {service} = createTestService('probe', 'probe:1');
    const popover = service.createLayer({kind: 'popover', anchor: {element: anchor ?? document.body}});
    const inside = document.createElement('button');

    popover.contentElement.append(inside);
    popover.setCleanup(() => {});
    popover.markReady();
    await Promise.resolve();

    try {
      inside.focus();
      expect(document.activeElement).toBe(inside);
    } finally {
      popover.close();
      layer.close();
      dispose();
    }
  });
});
