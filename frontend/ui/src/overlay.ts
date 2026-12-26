import {getMndwUiText} from './i18n.js';
import {computePopoverCoords} from './position/position.js';
import {type FocusTrap, createFocusTrap} from './focus.js';

export type UiCloseReason = 'escape' | 'outside' | 'api' | 'detached';

export type UiLayerPresentation = 'popover' | 'sheet';

export interface UiLayerOptions {
  anchor: HTMLElement;
  presentation?: UiLayerPresentation;
  title?: string;
  className?: string;
  /**
   * Sheets trap focus unless this is `false`. The fallback popover ignores it; the host popover traps only when it is
   * `true`.
   */
  trapFocus?: boolean;
}

export interface UiLayer {
  readonly contentElement: HTMLElement;
  readonly closed: Promise<UiCloseReason>;
  /** Retitles an open sheet. Popovers have no title, so their layers ignore it. */
  setTitle(title: string): void;
  close(): void;
  reposition(): void;
}

export interface UiOverlayProvider {
  open(options: UiLayerOptions): UiLayer;
}

interface FallbackLifecycle {
  readonly closed: Promise<UiCloseReason>;
  isClosed(): boolean;
  close(reason?: UiCloseReason): void;
}

/**
 * Close state shared by both fallback presentations: one settle promise, one idempotent `close`, and the document
 * Escape and outside-pointer listeners. `teardown` runs once, after those listeners are gone and before the promise
 * settles.
 */
function createFallbackLifecycle(isInside: (path: EventTarget[]) => boolean, teardown: () => void): FallbackLifecycle {
  let settle = (_reason: UiCloseReason): void => {};
  const closed = new Promise<UiCloseReason>((resolve) => {
    settle = resolve;
  });
  let isClosed = false;

  const close = (reason: UiCloseReason = 'api'): void => {
    if (isClosed) {
      return;
    }

    isClosed = true;

    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKeydown, true);
    teardown();
    settle(reason);
  };

  function onPointerDown(event: Event): void {
    if (isInside(event.composedPath())) {
      return;
    }

    close('outside');
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      close('escape');
    }
  }

  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKeydown, true);

  return {closed, isClosed: () => isClosed, close};
}

/**
 * The provider used when the host has not set one: unit tests, e2e fixtures and the palette playground. It is not a
 * supported way to run `@mndw/ui` outside the host. It has no scroll lock, no stacking and no styling of its own for
 * the sheet chrome.
 */
export function createFallbackProvider(): UiOverlayProvider {
  return {
    open(options: UiLayerOptions): UiLayer {
      if (options.presentation === 'sheet') {
        return createFallbackSheet(options);
      }

      const contentElement = document.createElement('div');

      contentElement.className = options.className ?? '';
      contentElement.style.position = 'fixed';
      contentElement.style.zIndex = '1000';
      contentElement.style.opacity = '0';
      contentElement.style.pointerEvents = 'none';

      document.body.appendChild(contentElement);

      const lifecycle = createFallbackLifecycle(
        (path) => path.includes(contentElement) || path.includes(options.anchor),
        () => {
          window.removeEventListener('resize', position);
          window.removeEventListener('scroll', position, true);
          contentElement.remove();
        },
      );

      function position(): void {
        if (lifecycle.isClosed()) {
          return;
        }

        const viewportHeight = window.innerHeight;
        const viewportWidth = window.innerWidth;
        const height = contentElement.offsetHeight;
        const width = contentElement.offsetWidth;
        const coords = computePopoverCoords(
          {element: options.anchor},
          {width, height},
          'bottom-start',
          {width: viewportWidth, height: viewportHeight},
        );

        contentElement.style.left = `${coords.left}px`;
        contentElement.style.top = `${coords.top}px`;
        contentElement.style.opacity = '1';
        contentElement.style.pointerEvents = 'auto';
      }

      window.addEventListener('resize', position);
      window.addEventListener('scroll', position, true);

      return {
        contentElement,
        closed: lifecycle.closed,
        setTitle: () => {},
        close: () => {
          lifecycle.close('api');
        },
        reposition: position,
      };
    },
  };
}

function createFallbackSheet(options: UiLayerOptions): UiLayer {
  const root = document.createElement('div');

  root.className = ['mndw-ui-sheet-root', options.className].filter(Boolean).join(' ');
  root.style.position = 'fixed';
  root.style.inset = '0';
  root.style.zIndex = '1000';
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.justifyContent = 'flex-end';

  const backdrop = document.createElement('div');

  backdrop.className = 'mndw-ui-sheet__backdrop';
  backdrop.style.position = 'absolute';
  backdrop.style.inset = '0';

  const initialTitle = options.title ?? getMndwUiText('select.overlay.title');
  const surface = document.createElement('div');

  surface.className = 'mndw-ui-sheet';

  surface.setAttribute('role', 'dialog');
  surface.setAttribute('aria-label', initialTitle);

  // The page behind is only inert for a screen reader when focus really cannot leave the sheet.
  if (options.trapFocus !== false) {
    surface.setAttribute('aria-modal', 'true');
  }

  surface.style.position = 'relative';
  surface.style.display = 'flex';
  surface.style.flexDirection = 'column';
  surface.style.width = '100%';
  surface.style.height = 'auto';
  surface.style.maxHeight = '100dvh';
  surface.style.minHeight = '0';

  const header = document.createElement('header');

  header.className = 'mndw-ui-sheet__header';
  header.style.display = 'flex';
  header.style.flexShrink = '0';
  header.style.alignItems = 'center';
  header.style.justifyContent = 'space-between';

  const title = document.createElement('span');

  title.textContent = initialTitle;

  const closeButton = document.createElement('button');

  closeButton.type = 'button';

  closeButton.setAttribute('aria-label', getMndwUiText('overlay.close'));

  const closeIcon = document.createElement('mndw-icon');

  closeIcon.setAttribute('name', 'x');
  closeButton.append(closeIcon);

  const body = document.createElement('div');

  body.className = 'mndw-ui-sheet__body';
  body.style.flex = '0 1 auto';
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.minHeight = '0';
  body.style.overflow = 'hidden';

  const contentElement = document.createElement('div');

  contentElement.style.display = 'flex';
  contentElement.style.flex = '1 1 auto';
  contentElement.style.flexDirection = 'column';
  contentElement.style.minHeight = '0';
  contentElement.style.overflow = 'hidden';

  let trap: FocusTrap | null = null;

  const lifecycle = createFallbackLifecycle(
    (path) => path.includes(surface),
    () => {
      trap?.deactivate();

      trap = null;

      closeButton.removeEventListener('click', onCloseButtonClick);
      root.remove();
    },
  );

  function onCloseButtonClick(): void {
    lifecycle.close('api');
  }

  body.appendChild(contentElement);
  header.append(title, closeButton);
  surface.append(header, body);
  root.append(backdrop, surface);
  document.body.appendChild(root);

  closeButton.addEventListener('click', onCloseButtonClick);

  if (options.trapFocus !== false) {
    requestAnimationFrame(() => {
      if (!lifecycle.isClosed()) {
        trap = createFocusTrap(surface, {restoreFocus: false});
      }
    });
  }

  return {
    contentElement,
    closed: lifecycle.closed,
    setTitle: (nextTitle: string): void => {
      title.textContent = nextTitle;

      surface.setAttribute('aria-label', nextTitle);
    },
    close: () => {
      lifecycle.close('api');
    },
    reposition: () => {},
  };
}

let injected: UiOverlayProvider | undefined;
let fallback: UiOverlayProvider | undefined;

export function setOverlayProvider(provider: UiOverlayProvider | undefined): void {
  injected = provider;
}

export function getOverlayProvider(): UiOverlayProvider {
  if (injected) {
    return injected;
  }

  fallback ??= createFallbackProvider();

  return fallback;
}
