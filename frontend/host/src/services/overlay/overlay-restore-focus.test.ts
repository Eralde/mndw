// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {mount, unmount} from 'svelte';
import OverlayHost from '../../components/overlay/OverlayHost.svelte';
import {createOverlayRuntime, createPluginOverlayService} from './overlay-manager.svelte.js';
import {deepActiveElement} from '@mndw/ui';
import type {OverlayOpenOptions, OverlayService, OverlaySession} from '@mndw/sdk';

type DialogKind = 'modal' | 'drawer';

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

// The host renders the shell on a microtask and the trap activates a frame after markReady().
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await nextFrame();
  await nextFrame();
}

describe('overlay focus restoration on close', () => {
  let host: ReturnType<typeof mount>;
  let opener: HTMLButtonElement;
  let elsewhere: HTMLButtonElement;
  let root: HTMLElement;
  let runtime: ReturnType<typeof createOverlayRuntime>;
  let bundle: ReturnType<typeof createPluginOverlayService>;
  let service: OverlayService;
  let sessions: OverlaySession[];

  beforeEach(() => {
    runtime = createOverlayRuntime();
    sessions = [];
    bundle = createPluginOverlayService('probe', 'probe:1', runtime);
    service = bundle.service;
    root = document.createElement('div');

    document.body.appendChild(root);

    host = mount(OverlayHost, {target: root, props: {runtime}});

    opener = document.createElement('button');
    elsewhere = document.createElement('button');

    document.body.append(opener, elsewhere);
    opener.focus();
  });

  afterEach(async () => {
    // An open layer keeps its focus trap, and the trap stack is module-global; close every layer so no trap
    // outlives its test.
    for (const session of sessions) {
      session.close();
      await session.closed;
    }

    await unmount(host);

    document.body.innerHTML = '';
  });

  /** `moveFocusOnClose` models a plugin that focuses another element as its dialog ends; cleanup runs after the trap is off. */
  const open = (
    options: Partial<OverlayOpenOptions> & {kind: DialogKind; moveFocusOnClose?: HTMLElement},
  ): OverlaySession => {
    const {moveFocusOnClose, ...rest} = options;
    const session = service.open({
      title: 'Settings',
      mount(target, layer) {
        target.appendChild(document.createElement('input'));

        if (moveFocusOnClose) {
          layer.setCleanup(() => moveFocusOnClose.focus());
        }
      },
      ...rest,
    });

    sessions.push(session);

    return session;
  };

  const closeButton = (): HTMLElement | null => root.querySelector<HTMLElement>('.mndw-overlay-dialog__close');

  const pressEscape = (): void => {
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
  };

  const clickOutside = (): void => {
    elsewhere.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, composed: true}));
  };

  // Every way a modal or drawer can end. An outside click closes only a layer that opts in.
  interface ClosePath {
    readonly name: string;
    readonly options?: Partial<OverlayOpenOptions>;
    readonly close: (session: OverlaySession) => void;
  }

  const closePaths: readonly ClosePath[] = [
    {name: 'Escape', close: pressEscape},
    {name: 'the close button', close: () => closeButton()?.click()},
    {name: 'an outside click', options: {closeOnOutsideClick: true}, close: clickOutside},
    {name: 'layer.close()', close: (session) => session.close()},
    {name: 'plugin unmount', close: () => bundle.dispose('plugin-unmount')},
    {name: 'navigation', close: () => bundle.dispose('host-navigation')},
  ];

  describe('nested popovers', () => {
    it('ends on the first popover\'s page anchor when plugin unmount closes both', async () => {
      // P2 is anchored to a control inside P1, so P2 must give focus back to P1 before P1 hands it to the page.
      const pageAnchor = document.createElement('button');
      const innerAnchor = document.createElement('button');
      const innerInput = document.createElement('input');

      document.body.appendChild(pageAnchor);

      const first = service.createLayer({kind: 'popover', anchor: {element: pageAnchor}});
      const second = service.createLayer({kind: 'popover', anchor: {element: innerAnchor}});

      first.contentElement.appendChild(innerAnchor);
      second.contentElement.appendChild(innerInput);
      first.markReady();
      second.markReady();
      await settle();
      innerInput.focus();
      expect(document.activeElement).toBe(innerInput);

      bundle.dispose('plugin-unmount');
      await Promise.all([first.closed, second.closed]);

      expect(document.activeElement).toBe(pageAnchor);
    });
  });

  describe.each<DialogKind>(['modal', 'drawer'])('%s', (kind) => {
    describe.each(closePaths)('closed by $name', (path) => {
      it('returns focus to the opener when focus is still inside the dialog', async () => {
        const session = open({kind, ...path.options});

        await settle();
        expect(document.activeElement).not.toBe(opener);

        path.close(session);
        await session.closed;

        expect(document.activeElement).toBe(opener);
      });

      it('returns focus to the opener when focus fell to body', async () => {
        const session = open({kind, ...path.options});

        await settle();
        (document.activeElement as HTMLElement).blur();
        expect(document.activeElement).toBe(document.body);

        path.close(session);
        await session.closed;

        expect(document.activeElement).toBe(opener);
      });

      it('leaves focus where the plugin moved it on purpose', async () => {
        const session = open({kind, moveFocusOnClose: elsewhere, ...path.options});

        await settle();
        path.close(session);
        await session.closed;

        expect(document.activeElement).toBe(elsewhere);
      });
    });

    it('does not restore focus with restoreFocus: false, even when focus is inside the dialog', async () => {
      const session = open({kind, restoreFocus: false});

      await settle();
      session.close();
      await session.closed;

      expect(document.activeElement).not.toBe(opener);
    });

    it('does not restore focus with restoreFocus: false, even when focus fell to body', async () => {
      const session = open({kind, restoreFocus: false});

      await settle();
      (document.activeElement as HTMLElement).blur();
      session.close();
      await session.closed;

      expect(document.activeElement).toBe(document.body);
    });

    it('does not restore focus when the opener left the page', async () => {
      const session = open({kind});

      await settle();
      opener.remove();
      session.close();
      await session.closed;

      expect(document.activeElement).toBe(document.body);
    });

    describe('a popover anchored inside the dialog', () => {
      // A popover is a separate layer, a sibling of the dialog, so focus in it is outside the dialog's own element.
      // Closing the dialog from code takes the popover with it, and focus must still reach the opener.
      const openWithPopover = async (
        popoverService: OverlayService,
      ): Promise<{dialog: OverlaySession; popoverInput: HTMLElement}> => {
        const trigger = document.createElement('button');
        const dialog = open({
          kind,
          mount(target) {
            target.appendChild(trigger);
          },
        });

        await settle();
        trigger.focus();

        const popoverInput = document.createElement('input');
        const popover = popoverService.createLayer({kind: 'popover', anchor: {element: trigger}});

        popover.contentElement.appendChild(popoverInput);
        popover.markReady();
        await settle();
        popoverInput.focus();
        expect(document.activeElement).toBe(popoverInput);

        return {dialog, popoverInput};
      };

      it('returns focus to the opener when the plugin closes the dialog while the popover holds focus', async () => {
        const {dialog} = await openWithPopover(service);

        dialog.close();
        await dialog.closed;

        expect(document.activeElement).toBe(opener);
      });

      it('does the same for a popover another instance owns, like a table column menu', async () => {
        const {dialog} = await openWithPopover(createPluginOverlayService('@mndw/ui', '@mndw/ui:1', runtime).service);

        dialog.close();
        await dialog.closed;

        expect(document.activeElement).toBe(opener);
      });

      it('does the same when plugin unmount closes the dialog', async () => {
        const {dialog} = await openWithPopover(createPluginOverlayService('@mndw/ui', '@mndw/ui:1', runtime).service);

        bundle.dispose('plugin-unmount');
        await dialog.closed;

        expect(document.activeElement).toBe(opener);
      });
    });

    describe('shadow DOM', () => {
      // A control with a shadow root: document.activeElement is the host, the real focus is in the shadow tree.
      const shadowControl = (): {control: HTMLElement; inner: HTMLInputElement} => {
        const control = document.createElement('div');
        const inner = document.createElement('input');

        control.attachShadow({mode: 'open', delegatesFocus: true}).appendChild(inner);

        return {control, inner};
      };

      it('counts a focused control inside a shadow root in the dialog as inside', async () => {
        const {control, inner} = shadowControl();
        const session = open({
          kind,
          mount(target) {
            target.appendChild(control);
          },
        });

        await settle();
        inner.focus();
        expect(deepActiveElement()).toBe(inner);

        session.close();
        await session.closed;

        expect(document.activeElement).toBe(opener);
      });

      it('leaves focus on a control with a shadow root outside the dialog', async () => {
        const {control, inner} = shadowControl();

        document.body.appendChild(control);

        const session = open({kind, moveFocusOnClose: inner});

        await settle();
        session.close();
        await session.closed;

        expect(deepActiveElement()).toBe(inner);
      });
    });

    describe('stacked layers', () => {
      // The upper layer is opened from a control inside the lower one, as a nested dialog is.
      const openStack = async (): Promise<{lower: OverlaySession; upper: OverlaySession; lowerButton: HTMLElement}> => {
        const lowerButton = document.createElement('button');
        const lower = open({
          kind,
          mount(target) {
            target.appendChild(lowerButton);
          },
        });

        await settle();
        lowerButton.focus();

        const upper = open({kind: 'modal'});

        await settle();

        return {lower, upper, lowerButton};
      };

      it('returns focus into the layer below when the top layer closes, not to the page opener', async () => {
        const {lower, upper, lowerButton} = await openStack();

        upper.close();
        await upper.closed;

        expect(document.activeElement).toBe(lowerButton);
        expect(lower.isOpen).toBe(true);
      });

      it('then returns focus to the page opener when the lower layer closes', async () => {
        const {lower, upper, lowerButton} = await openStack();

        upper.close();
        await upper.closed;
        expect(document.activeElement).toBe(lowerButton);

        lower.close();
        await lower.closed;

        expect(document.activeElement).toBe(opener);
      });

      it('does not pull focus from the top layer when the layer below closes first', async () => {
        const {lower, upper} = await openStack();
        const upperInput = upper.contentElement.querySelector<HTMLElement>('input');

        upperInput?.focus();
        expect(document.activeElement).toBe(upperInput);

        lower.close();
        await lower.closed;

        expect(document.activeElement).toBe(upperInput);
        expect(upper.isOpen).toBe(true);
      });

      it('ends on the page opener when the top layer is still cleaning up as the stack closes', async () => {
        const lowerButton = document.createElement('button');
        const lower = open({
          kind,
          mount(target) {
            target.appendChild(lowerButton);
          },
        });

        await settle();
        lowerButton.focus();

        const upper = open({
          kind: 'modal',
          mount(target, layer) {
            target.appendChild(document.createElement('input'));
            layer.setCleanup(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
          },
        });

        await settle();
        bundle.dispose('plugin-unmount');
        await Promise.all([lower.closed, upper.closed]);

        expect(document.activeElement).toBe(opener);
      });

      it.each(['plugin-unmount', 'host-navigation'] as const)(
        'ends on the page opener when %s closes the whole stack',
        async (reason) => {
          const {lower, upper} = await openStack();

          bundle.dispose(reason);
          await Promise.all([lower.closed, upper.closed]);

          expect(document.activeElement).toBe(opener);
        },
      );
    });
  });
});
