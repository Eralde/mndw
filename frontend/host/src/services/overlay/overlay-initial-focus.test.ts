// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {mount, unmount} from 'svelte';
import OverlayHost from '../../components/overlay/OverlayHost.svelte';
import {createOverlayRuntime, createPluginOverlayService} from './overlay-manager.svelte.js';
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

function buildHeading(): HTMLElement {
  const heading = document.createElement('h3');

  heading.textContent = 'Details';
  heading.tabIndex = -1;

  heading.setAttribute('data-overlay-initial-focus', '');

  return heading;
}

describe('overlay initial focus', () => {
  let host: ReturnType<typeof mount>;
  let opener: HTMLButtonElement;
  let root: HTMLElement;
  let runtime: ReturnType<typeof createOverlayRuntime>;
  let sessions: OverlaySession[];
  let service: OverlayService;

  beforeEach(() => {
    runtime = createOverlayRuntime();
    sessions = [];
    service = createPluginOverlayService('probe', 'probe:1', runtime).service;
    root = document.createElement('div');

    document.body.appendChild(root);

    host = mount(OverlayHost, {target: root, props: {runtime}});

    opener = document.createElement('button');

    document.body.appendChild(opener);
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

  const open = (options: OverlayOpenOptions): OverlaySession => {
    const session = service.open(options);

    sessions.push(session);

    return session;
  };
  const closeButton = () => root.querySelector<HTMLElement>('.mndw-overlay-dialog__close');

  describe.each<DialogKind>(['modal', 'drawer'])('%s', (kind) => {
    it('focuses a marked static heading, even when a tabbable control comes first', async () => {
      const heading = buildHeading();

      open({
        kind,
        title: 'Settings',
        mount(target) {
          const button = document.createElement('button');

          button.textContent = 'Apply';

          target.append(button, heading);
        },
      });
      await settle();

      expect(document.activeElement).toBe(heading);
    });

    it('focuses the first tabbable content element when nothing is marked, not the shell close button', async () => {
      let first: HTMLElement | undefined;

      open({
        kind,
        title: 'Settings',
        mount(target) {
          const heading = document.createElement('h3');
          const input = document.createElement('input');
          const button = document.createElement('button');

          heading.tabIndex = -1;
          heading.textContent = 'Details';
          first = input;

          target.append(heading, input, button);
        },
      });
      await settle();

      expect(closeButton()).not.toBeNull();
      expect(document.activeElement).toBe(first);
    });

    it('moves focus to the shell close button when the marked element cannot take focus', async () => {
      const heading = document.createElement('h3');
      const input = document.createElement('input');

      heading.setAttribute('data-overlay-initial-focus', '');

      // happy-dom focuses any element; in a browser focus() on an <h3> without tabindex does nothing.
      heading.focus = () => {};

      open({
        kind,
        title: 'Settings',
        mount(target) {
          target.append(heading, input);
        },
      });
      await settle();

      // The trap's container is the whole layer, so its first tabbable is the close button, not the content's input.
      expect(document.activeElement).toBe(closeButton());
      expect(document.activeElement).not.toBe(input);
    });

    it('returns focus to the opener when the dialog closes', async () => {
      const session = open({
        kind,
        title: 'Settings',
        mount(target) {
          target.appendChild(buildHeading());
        },
      });

      await settle();
      expect(document.activeElement).not.toBe(opener);

      session.close();
      await session.closed;

      expect(document.activeElement).toBe(opener);
    });

    it('waits for an async mount to resolve, then focuses the content it inserted', async () => {
      const heading = buildHeading();
      let release = (): void => {};

      open({
        kind,
        title: 'Settings',
        async mount(target) {
          // A framework that renders on a later tick lands here; the layer is ready only once this resolves.
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          target.appendChild(heading);
        },
      });
      await settle();

      // Not ready yet: a host that treated the layer as ready at once would have focused the shell by now.
      expect(document.activeElement).toBe(opener);

      release();
      await settle();

      expect(document.activeElement).toBe(heading);
    });

    it('does not focus content that arrives after the layer is ready; focus stays on the shell', async () => {
      const heading = buildHeading();
      const session = open({kind, title: 'Settings', mount() {}});

      // mount() returned without rendering, so the layer was ready, and the trap active, before any content existed.
      await settle();
      expect(document.activeElement).toBe(closeButton());

      session.contentElement.appendChild(heading);
      await settle();

      expect(heading.isConnected).toBe(true);
      expect(document.activeElement).toBe(closeButton());
    });
  });
});
