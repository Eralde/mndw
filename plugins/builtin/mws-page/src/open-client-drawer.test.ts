import type {OverlayLayer, OverlayOpenOptions, PluginContext} from '@mndw/sdk';
import {Subject} from 'rxjs';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import type {ClientDetailsSource} from './client-details-source';

const mountComponentInOverlay = vi.fn();

let openClientDrawer: typeof import('./open-client-drawer').openClientDrawer;
let ClientDrawerComponent: typeof import('./components/client-drawer/client-drawer.component').ClientDrawerComponent;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock(
    '@mndw/sdk/angular',
    async (importOriginal) => ({
      ...await importOriginal<typeof import('@mndw/sdk/angular')>(),
      mountComponentInOverlay,
    }),
  );

  ({openClientDrawer} = await import('./open-client-drawer'));
  ({ClientDrawerComponent} = await import('./components/client-drawer/client-drawer.component'));
});

afterAll(() => {
  vi.doUnmock('@mndw/sdk/angular');
  vi.resetModules();
});

const mountOptions = (open: ReturnType<typeof vi.fn>): OverlayOpenOptions => {
  return open.mock.calls[0][0] as OverlayOpenOptions;
};

const fakeLayer = (): OverlayLayer => {
  return {
    signal: new AbortController().signal,
    setCleanup: vi.fn(),
    close: vi.fn(),
  } as unknown as OverlayLayer;
};

const context = (open: ReturnType<typeof vi.fn>): PluginContext => {
  return {overlay: {open}} as unknown as PluginContext;
};

describe('openClientDrawer', () => {
  beforeEach(() => mountComponentInOverlay.mockReset());

  it('opens a drawer as wide as the node drawer and delegates Angular mounting to the SDK helper', () => {
    const open = vi.fn(() => ({onClose: vi.fn()}));
    const ctx = context(open);
    const appRef = {} as never;
    const source: ClientDetailsSource = {open: vi.fn(() => new Subject())};

    openClientDrawer(ctx, appRef, source, '02:7d:4a:91:c3:43', 'Device');

    const openOpts = mountOptions(open);

    expect(openOpts.kind).toBe('drawer');
    expect(openOpts.width).toBe(960);
    expect(openOpts.title).toBe('Device');

    const target = document.createElement('div');
    const layer = fakeLayer();

    openOpts.mount(target, layer, layer.signal);

    expect(mountComponentInOverlay).toHaveBeenCalledOnce();

    const helperArgs = mountComponentInOverlay.mock.calls[0][0];

    expect(helperArgs.appRef).toBe(appRef);
    expect(helperArgs.target).toBe(target);
    expect(helperArgs.layer).toBe(layer);
    expect(helperArgs.component).toBe(ClientDrawerComponent);
    expect(typeof helperArgs.setup).toBe('function');
  });

  it('subscribes by MAC, passes snapshots to the drawer, and unsubscribes with the overlay', () => {
    const open = vi.fn(() => ({onClose: vi.fn()}));
    const ctx = context(open);
    const snapshots = new Subject<null>();
    const sourceOpen = vi.fn(() => snapshots);
    const source: ClientDetailsSource = {open: sourceOpen};
    const setInput = vi.fn();
    const layer = fakeLayer();

    openClientDrawer(ctx, {} as never, source, '02:7d:4a:91:c3:43', 'Device');
    mountOptions(open).mount(document.createElement('div'), layer, layer.signal);

    const {setup} = mountComponentInOverlay.mock.calls[0][0];
    const cleanup = setup({setInput, instance: {}});

    expect(sourceOpen).toHaveBeenCalledWith('02:7d:4a:91:c3:43', layer.signal);
    snapshots.next(null);
    expect(setInput).toHaveBeenCalledWith('details', null);
    cleanup();
    expect(snapshots.observed).toBe(false);
  });

  describe('when the window closes', () => {
    const closeWith = (): () => void => {
      let listener: () => void = () => undefined;
      const open = vi.fn(() => ({onClose: (callback: () => void) => void (listener = callback)}));

      openClientDrawer(context(open), {} as never, {open: vi.fn(() => new Subject())}, '02:7d:4a:91:c3:43', 'Device');

      return () => listener();
    };

    afterEach(() => {
      document.body.replaceChildren();
    });

    it.each([['data-entry-id'], ['data-client-mac']])(
      'gives the focus to the card or the button of the client (%s), when the focus is on the page',
      async (attribute) => {
        const other = document.createElement('button');
        const target = document.createElement('button');

        other.setAttribute(attribute, '02:7d:4a:91:c3:99');
        target.setAttribute(attribute, '02:7d:4a:91:c3:43');
        document.body.append(other, target);

        closeWith()();
        await new Promise((done) => setTimeout(done, 0));

        expect(document.activeElement).toBe(target);
      },
    );

    it('leaves the focus where it is when it is not on the page', async () => {
      const field = document.createElement('input');
      const target = document.createElement('button');

      target.dataset.entryId = '02:7d:4a:91:c3:43';

      document.body.append(field, target);
      field.focus();

      closeWith()();
      await new Promise((done) => setTimeout(done, 0));

      expect(document.activeElement).toBe(field);
    });
  });
});
