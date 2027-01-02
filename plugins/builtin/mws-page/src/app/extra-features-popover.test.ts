import type {HostNavigation, HostTarget, OverlayCloseEvent, OverlayLayer, OverlayService} from '@mndw/sdk';
import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it, vi} from 'vitest';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import type {ExtraFeaturesAvailability, ExtraFeaturesSetupReason} from '../services/mws-data.service';
import {openExtraFeaturesPopover} from './extra-features-popover';

interface FakeLayer extends OverlayLayer {
  runCleanup: () => void;
}

function createOverlay(): {
  overlay: OverlayService;
  layer: FakeLayer;
  anchor: HTMLElement;
  createLayer: ReturnType<typeof vi.fn>;
  markReady: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const anchor = document.createElement('button');
  const contentElement = document.createElement('div');
  const hostElement = document.createElement('div');
  const abortController = new AbortController();
  let cleanup: (() => void) | undefined;
  const close = vi.fn();
  const markReady = vi.fn();
  const layer: FakeLayer = {
    anchor: undefined,
    hostElement,
    contentElement,
    isOpen: true,
    state: 'open',
    signal: abortController.signal,
    closed: Promise.resolve<OverlayCloseEvent>({reason: 'api'}),
    close,
    setCleanup: vi.fn((value) => {
      cleanup = typeof value === 'function' ? value : undefined;
    }),
    markReady,
    update: vi.fn(),
    onClose: vi.fn(() => () => undefined),
    runCleanup: () => cleanup?.(),
  };
  const createLayer = vi.fn(() => layer);
  const overlay = {
    createLayer,
    open: vi.fn(),
    closeAll: vi.fn(),
  } as unknown as OverlayService;

  return {overlay, layer, anchor, createLayer, markReady, close};
}

const states: ExtraFeaturesAvailability[] = [
  'checking',
  'active',
  'starting',
  'unavailable',
  'limited',
  'blocked',
  'incompatible',
];

const hiddenNavigation: HostNavigation = {href: () => undefined, navigate: () => false};

function openPopover(
  overlay: OverlayService,
  anchor: HTMLElement,
  availability: ExtraFeaturesAvailability,
  t: (key: string) => string,
  navigation: HostNavigation = hiddenNavigation,
  setupReasons: readonly ExtraFeaturesSetupReason[] = [],
): ReturnType<typeof openExtraFeaturesPopover> {
  return openExtraFeaturesPopover(overlay, anchor, availability, t, navigation, setupReasons);
}

describe('openExtraFeaturesPopover', () => {
  it('creates a non-modal anchored popover with host dismissal behavior', () => {
    const {overlay, anchor, createLayer, markReady} = createOverlay();

    openPopover(overlay, anchor, 'checking', (key) => key);

    expect(createLayer).toHaveBeenCalledWith({
      kind: 'popover',
      anchor: {element: anchor},
      placement: 'bottom-start',
      closeOnEscape: true,
      closeOnOutsideClick: true,
      trapFocus: false,
      restoreFocus: true,
      lockScroll: false,
    });
    expect(markReady).toHaveBeenCalledOnce();
  });

  it.each(states)('renders distinct labelled content for %s', (state) => {
    const {overlay, layer, anchor} = createOverlay();

    openPopover(overlay, anchor, state, (key) => key);

    const group = layer.contentElement.querySelector('[role="group"]');
    const title = group?.querySelector('h2');
    const body = group?.querySelector('p');

    expect(group?.getAttribute('aria-labelledby')).toBe(title?.id);
    expect(title?.textContent).toContain(`extra-features.popover.${state}.title`);
    expect(body?.textContent).toContain(`extra-features.popover.${state}.body`);
  });

  it('renders an opaque token-backed surface', () => {
    const {overlay, layer, anchor} = createOverlay();

    openPopover(overlay, anchor, 'active', (key) => key);

    const group = layer.contentElement.querySelector<HTMLElement>('[role="group"]');

    expect(group?.style.background).toBe('var(--mndw-surface-raised)');
    expect(group?.style.color).toBe('var(--mndw-text)');
    expect(group?.style.borderWidth).toBe('1px');
    expect(group?.style.borderStyle).toBe('solid');
    expect(group?.style.borderColor).toBe('var(--mndw-border)');
  });

  it.each(states)('links %s popover content to Settings through host navigation', (state) => {
    const popover = createOverlay();
    const target: HostTarget = {kind: 'settings', tab: 'general'};
    const href = vi.fn(() => '/host/settings/general');
    const navigate = vi.fn(() => true);
    const navigation: HostNavigation = {
      href,
      navigate,
    };

    openPopover(popover.overlay, popover.anchor, state, (key) => key, navigation);

    const link = popover.layer.contentElement.querySelector<HTMLAnchorElement>('a');

    expect(href).toHaveBeenCalledWith(target);
    expect(link?.getAttribute('href')).toBe('/host/settings/general');

    const click = new MouseEvent('click', {bubbles: true, cancelable: true});
    const preventDefault = vi.spyOn(click, 'preventDefault');

    link?.dispatchEvent(click);

    expect(navigate).toHaveBeenCalledWith(target);
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it('follows the reasons to the tab that fixes them while it is open', () => {
    const {overlay, anchor} = createOverlay();
    const navigation = {href: vi.fn(() => '/host/settings'), navigate: vi.fn()};
    const controller = openPopover(overlay, anchor, 'blocked', (key) => key, navigation, ['capability']);

    expect(navigation.href).toHaveBeenLastCalledWith({kind: 'settings', tab: 'plugins'});

    controller.update('blocked', ['controller-token']);

    expect(navigation.href).toHaveBeenLastCalledWith({kind: 'settings', tab: 'general'});
  });

  it('styles the Settings link with the shared theme link class', () => {
    const popover = createOverlay();
    const navigation: HostNavigation = {
      href: () => '/host/settings/general',
      navigate: () => true,
    };

    openPopover(popover.overlay, popover.anchor, 'blocked', (key) => key, navigation);

    const link = popover.layer.contentElement.querySelector<HTMLAnchorElement>('a');

    expect(link?.classList.contains('mndw-link')).toBe(true);
  });

  it('does not render the Settings action when host navigation has no href', () => {
    const popover = createOverlay();
    const href = vi.fn(() => undefined);
    const navigation: HostNavigation = {
      href,
      navigate: vi.fn(() => true),
    };

    openPopover(popover.overlay, popover.anchor, 'unavailable', (key) => key, navigation);

    expect(popover.layer.contentElement.querySelector('a')).toBeNull();
  });

  it('does not prevent the default link action when host navigation declines', () => {
    const popover = createOverlay();
    const navigate = vi.fn(() => false);
    const navigation: HostNavigation = {
      href: vi.fn(() => '/host/settings/general'),
      navigate,
    };

    openPopover(popover.overlay, popover.anchor, 'unavailable', (key) => key, navigation);

    const link = popover.layer.contentElement.querySelector<HTMLAnchorElement>('a');
    const click = new MouseEvent('click', {bubbles: true, cancelable: true});
    const preventDefault = vi.spyOn(click, 'preventDefault');

    link?.dispatchEvent(click);

    expect(navigate).toHaveBeenCalledWith({kind: 'settings', tab: 'general'});
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('updates current content, delegates close, and cleans mounted DOM', () => {
    const {overlay, layer, anchor, close} = createOverlay();
    const controller = openPopover(overlay, anchor, 'active', (key) => key);

    controller.update('limited');
    expect(layer.contentElement.textContent).toContain('extra-features.popover.limited.body');
    expect(layer.contentElement.textContent).not.toContain('extra-features.popover.active.body');

    controller.close();
    expect(close).toHaveBeenCalledOnce();
    expect(layer.contentElement.childElementCount).toBe(1);

    layer.runCleanup();
    expect(layer.contentElement.childElementCount).toBe(0);
  });

  it('renders combined blocker setup copy from machine-readable reasons', () => {
    const {overlay, layer, anchor} = createOverlay();
    const reasons: ExtraFeaturesSetupReason[] = ['capability', 'controller-token'];

    openPopover(overlay, anchor, 'blocked', (key) => key, hiddenNavigation, reasons);

    expect(layer.contentElement.textContent).toContain('extra-features.popover.blocked.combined.body');
  });

  it('points controller-session blockers to background device access in both locales', () => {
    const cases = [
      {
        catalog: enCatalog,
        capability: 'Grant the plugin the required capability in settings.',
        controller: 'Turn on background device access in settings.',
        combined: 'Grant the plugin the required capability and turn on background device access in settings.',
      },
      {
        catalog: ruCatalog,
        capability: 'Выдайте плагину нужный доступ в настройках.',
        controller: 'Включите фоновый доступ к устройству в настройках.',
        combined: 'Выдайте плагину нужный доступ и включите фоновый доступ к устройству в настройках.',
      },
    ];

    for (const {catalog, capability, controller, combined} of cases) {
      const i18n = createTestI18n(catalog);
      const translate = (key: string): string => i18n.t(key);
      const capabilityPopover = createOverlay();

      openPopover(
        capabilityPopover.overlay,
        capabilityPopover.anchor,
        'blocked',
        translate,
        hiddenNavigation,
        [
          'capability',
        ],
      );
      expect(capabilityPopover.layer.contentElement.querySelector('p')?.textContent).toBe(capability);

      const controllerPopover = createOverlay();

      openPopover(
        controllerPopover.overlay,
        controllerPopover.anchor,
        'blocked',
        translate,
        hiddenNavigation,
        [
          'controller-token',
        ],
      );
      expect(controllerPopover.layer.contentElement.querySelector('p')?.textContent).toBe(controller);

      const combinedPopover = createOverlay();

      openPopover(
        combinedPopover.overlay,
        combinedPopover.anchor,
        'blocked',
        translate,
        hiddenNavigation,
        [
          'capability',
          'controller-token',
        ],
      );
      expect(combinedPopover.layer.contentElement.querySelector('p')?.textContent).toBe(combined);
    }
  });

  it('renders extender-session setup copy for unavailable availability', () => {
    const {overlay, layer, anchor} = createOverlay();

    openPopover(overlay, anchor, 'unavailable', (key) => key, hiddenNavigation, ['extender-session']);

    expect(layer.contentElement.textContent).toContain('extra-features.popover.unavailable.extender-session.body');
  });
});
