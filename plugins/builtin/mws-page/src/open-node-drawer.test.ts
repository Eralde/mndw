import type {OverlayLayer, OverlayOpenOptions, PluginContext} from '@mndw/sdk';
import {Subject} from 'rxjs';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from './domain/mws/mws.types';
import type {NodeDetailsSource} from './node-details-source';

const mountComponentInOverlay = vi.fn();

let openNodeDrawer: typeof import('./open-node-drawer').openNodeDrawer;
let NodeDrawerComponent: typeof import('./components/node-drawer/node-drawer.component').NodeDrawerComponent;

// Without per-file isolation the module cache outlives this file. A static import would reuse the module another
// file already loaded against the real SDK, and a hoisted mock would leave a stubbed copy for the files after this
// one. So the module graph is loaded fresh under the mock and dropped again afterwards.
beforeAll(async () => {
  vi.resetModules();
  vi.doMock(
    '@mndw/sdk/angular',
    async (importOriginal) => ({
      ...await importOriginal<typeof import('@mndw/sdk/angular')>(),
      mountComponentInOverlay,
    }),
  );

  ({openNodeDrawer} = await import('./open-node-drawer'));
  ({NodeDrawerComponent} = await import('./components/node-drawer/node-drawer.component'));
});

afterAll(() => {
  vi.doUnmock('@mndw/sdk/angular');
  vi.resetModules();
});

const makeNode = (name: string): MwsNode => ({
  id: 'node-1',
  cid: null,
  name,
  model: null,
  ip: null,
  mac: '02:7d:4a:91:c3:10',
  isController: true,
  isOnline: true,
  fw: null,
  fwAvailable: null,
  system: null,
  backhaul: null,
  parent: null,
  children: [],
  clients: [],
  dualBand: false,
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

describe('openNodeDrawer', () => {
  beforeEach(() => mountComponentInOverlay.mockReset());

  it('opens a drawer and delegates Angular mounting to the SDK helper', () => {
    const open = vi.fn(() => ({onClose: vi.fn()}));
    const ctx = context(open);
    const appRef = {} as never;
    const source: NodeDetailsSource = {open: vi.fn(() => new Subject<MwsNode | null>())};

    openNodeDrawer(ctx, appRef, source, 'node-1', 'Mesh node');

    const openOpts = mountOptions(open);

    expect(openOpts.kind).toBe('drawer');
    expect(openOpts.title).toBe('Mesh node');

    const target = document.createElement('div');
    const layer = fakeLayer();

    openOpts.mount(target, layer, layer.signal);

    expect(mountComponentInOverlay).toHaveBeenCalledOnce();

    const helperArgs = mountComponentInOverlay.mock.calls[0][0];

    expect(helperArgs.appRef).toBe(appRef);
    expect(helperArgs.target).toBe(target);
    expect(helperArgs.layer).toBe(layer);
    expect(helperArgs.component).toBe(NodeDrawerComponent);
    expect(typeof helperArgs.setup).toBe('function');
  });

  it('uses the localized generic title supplied by the app', () => {
    const open = vi.fn(() => ({onClose: vi.fn()}));
    const ctx = context(open);
    const source: NodeDetailsSource = {open: vi.fn(() => new Subject<MwsNode | null>())};

    openNodeDrawer(ctx, {} as never, source, 'node-1', 'Узел сети');

    expect(mountOptions(open).title).toBe('Узел сети');
  });

  it('setup subscribes with the layer signal and returns an unsubscribe', () => {
    const open = vi.fn(() => ({onClose: vi.fn()}));
    const ctx = context(open);
    const subject = new Subject<MwsNode | null>();
    const sourceOpen = vi.fn(() => subject);
    const source: NodeDetailsSource = {open: sourceOpen};
    const setInput = vi.fn();

    openNodeDrawer(ctx, {} as never, source, 'node-1', 'Mesh node');

    const openOpts = mountOptions(open);
    const layer = fakeLayer();

    openOpts.mount(document.createElement('div'), layer, layer.signal);

    const {setup} = mountComponentInOverlay.mock.calls[0][0];
    const cleanup = setup({setInput, instance: {closeRequested: new Subject<void>()}});

    expect(sourceOpen).toHaveBeenCalledWith('node-1', layer.signal);
    expect(subject.observed).toBe(true);
    cleanup();
    expect(subject.observed).toBe(false);
  });

  it('closes the drawer layer when the drawer asks to close, and stops listening on cleanup', () => {
    const open = vi.fn(() => ({onClose: vi.fn()}));
    const closeRequested = new Subject<void>();

    openNodeDrawer(
      context(open),
      {} as never,
      {open: vi.fn(() => new Subject<MwsNode | null>())},
      'node-1',
      'Mesh node',
    );

    const close = vi.fn();
    const layer = {...fakeLayer(), close} as unknown as OverlayLayer;

    mountOptions(open).mount(document.createElement('div'), layer, layer.signal);

    const {setup} = mountComponentInOverlay.mock.calls[0][0];
    const cleanup = setup({setInput: vi.fn(), instance: {closeRequested}});

    closeRequested.next();

    expect(close).toHaveBeenCalledWith(undefined, 'action');

    cleanup();

    expect(closeRequested.observed).toBe(false);
  });

  it('keeps the generic overlay title when a later node snapshot changes the name', () => {
    const update = vi.fn();
    const open = vi.fn(() => ({onClose: vi.fn(), update}));
    const ctx = context(open);
    const snapshots = new Subject<MwsNode | null>();
    const source: NodeDetailsSource = {open: vi.fn(() => snapshots)};
    const setInput = vi.fn();

    openNodeDrawer(ctx, {} as never, source, 'node-1', 'Mesh node');

    const openOpts = mountOptions(open);
    const layer = fakeLayer();

    openOpts.mount(document.createElement('div'), layer, layer.signal);

    const {setup} = mountComponentInOverlay.mock.calls[0][0];

    setup({setInput, instance: {closeRequested: new Subject<void>()}});

    const renamed = makeNode('Externally renamed');

    snapshots.next(renamed);

    expect(setInput).toHaveBeenCalledWith('node', renamed);
    expect(update).not.toHaveBeenCalled();
    expect(openOpts.title).toBe('Mesh node');
    expect(setInput.mock.calls.some(([name]) => name === 'setTitle')).toBe(false);
  });
});
