import type {OverlayLayer, OverlayOpenOptions, OverlayService} from '@mndw/sdk';
import {Subject} from 'rxjs';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const mountComponentInOverlay = vi.fn();

let openMapSettingsDialog: typeof import('./open-map-settings-dialog').openMapSettingsDialog;
let MapSettingsDialogComponent:
  typeof import('./components/map-settings-dialog/map-settings-dialog.component').MapSettingsDialogComponent;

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

  ({openMapSettingsDialog} = await import('./open-map-settings-dialog'));
  ({MapSettingsDialogComponent} = await import('./components/map-settings-dialog/map-settings-dialog.component'));
});

afterAll(() => {
  vi.doUnmock('@mndw/sdk/angular');
  vi.resetModules();
});

describe('openMapSettingsDialog', () => {
  beforeEach(() => mountComponentInOverlay.mockReset());

  function open(): OverlayOpenOptions {
    const service = {open: vi.fn()} as unknown as OverlayService;

    openMapSettingsDialog(service, {} as never, 'Map settings');

    return (service.open as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0] as OverlayOpenOptions;
  }

  it('opens a modal that closes on Escape, outside clicks, and focus returns to the gear', () => {
    const options = open();

    expect(options.kind).toBe('modal');
    expect(options.title).toBe('Map settings');
    expect(options.closeOnEscape).toBe(true);
    expect(options.closeOnOutsideClick).toBe(true);
    expect(options.restoreFocus).toBe(true);
    expect(options.showCloseButton).toBe(true);
  });

  it('mounts the form and closes the layer from its close button', () => {
    const options = open();
    const target = document.createElement('div');
    const close = vi.fn();
    const layer = {
      signal: new AbortController().signal,
      setCleanup: vi.fn(),
      close,
    } as unknown as OverlayLayer;
    const closeDialogEvent = new Subject<void>();

    options.mount(target, layer, layer.signal);

    expect(mountComponentInOverlay).toHaveBeenCalledOnce();

    const helperArgs = mountComponentInOverlay.mock.calls[0][0];

    expect(helperArgs.component).toBe(MapSettingsDialogComponent);
    expect(helperArgs.target).toBe(target);
    expect(helperArgs.layer).toBe(layer);

    const cleanup = helperArgs.setup({instance: {closeDialogEvent}});

    closeDialogEvent.next();

    expect(close).toHaveBeenCalledWith(undefined, 'action');

    cleanup();
    expect(closeDialogEvent.observed).toBe(false);
  });
});
