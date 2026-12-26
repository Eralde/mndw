import type {TileAction} from '@mndw/sdk';
import {
  type HeaderActions,
  type HeaderActionsMeasurement,
  createHeaderActions,
  splitHeaderActions,
} from '../header-actions/header-actions.js';
import {type OverlayRuntime, createPluginOverlayService} from '../services/overlay/overlay-manager.svelte.js';

export interface TileHeaderMount {
  setActions(actions: readonly TileAction[]): void;
  useHeaderSlot(): HTMLElement;
  fitHeight(): void;
  clear(): void;
}

export interface TileHeader {
  readonly element: HTMLElement;
  readonly title: HTMLHeadingElement;
  readonly closeButton: HTMLButtonElement;
  setTheme(theme: string): void;
  setTitle(title: string): void;
  setManifestLabel(label: string): void;
  getTitle(): string;
  createMount(fitHeight?: () => void): TileHeaderMount;
}

interface TileHeaderOptions {
  readonly id: string;
  readonly pluginName: string;
  readonly label: string;
  readonly onRemove: () => void;
  readonly hostT: (key: string, values?: Record<string, unknown>) => string;
  readonly overlayRuntime: OverlayRuntime;
}

let mountSequence = 0;

export function splitTileActions(options: {
  count: number;
  availablePx: number;
  buttonPx: number;
  gapPx: number;
}): number {
  const {count, buttonPx, ...rest} = options;

  return splitHeaderActions({
    widths: Array.from({length: Math.max(0, Math.floor(count))}, () => buttonPx),
    morePx: buttonPx,
    ...rest,
  });
}

function cssLengthPx(value: string, fallback: number, element: Element): number {
  const numeric = Number.parseFloat(value);

  if (!Number.isFinite(numeric)) {
    return fallback;
  }

  if (value.trim().endsWith('rem')) {
    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;

    return numeric * rootFontSize;
  }

  if (value.trim().endsWith('em')) {
    const fontSize = Number.parseFloat(getComputedStyle(element).fontSize) || 16;

    return numeric * fontSize;
  }

  return numeric;
}

function actionMeasurement(
  header: HTMLElement,
  title: HTMLElement,
  closeButton: HTMLElement,
): HeaderActionsMeasurement | null {
  const headerWidth = header.getBoundingClientRect().width;

  if (headerWidth <= 0) {
    return null;
  }

  const titleStyle = getComputedStyle(title);
  const closeStyle = getComputedStyle(closeButton);
  const actionsStyle = getComputedStyle(header.querySelector('.mndw-grid-tile__actions') ?? header);
  const closeRectWidth = closeButton.getBoundingClientRect().width;
  const closeWidth = closeRectWidth > 0 ? closeRectWidth : cssLengthPx(closeStyle.width, 20, closeButton);
  const closeMargin = cssLengthPx(
    closeStyle.marginInlineStart || closeStyle.marginLeft,
    0,
    closeButton,
  ) + cssLengthPx(closeStyle.marginInlineEnd || closeStyle.marginRight, 0, closeButton);
  const titleMinWidth = cssLengthPx(titleStyle.getPropertyValue('--mndw-tile-title-min'), 48, title);
  const gapPx = cssLengthPx(actionsStyle.gap || actionsStyle.columnGap, 2, header);

  return {availablePx: headerWidth - closeWidth - closeMargin - titleMinWidth, gapPx};
}

export function createTileHeader(options: TileHeaderOptions): TileHeader {
  const {id, pluginName, label, onRemove, hostT, overlayRuntime} = options;
  const element = document.createElement('div');

  element.className = 'mndw-grid-tile__header';

  const title = document.createElement('h2');

  title.id = `${id}-title`;
  title.tabIndex = -1;
  title.className = 'mndw-grid-tile__title mndw-type-heading-3';
  title.textContent = label;

  title.setAttribute('data-manifest-label', label);

  const actionsElement = document.createElement('div');

  actionsElement.className = 'mndw-grid-tile__actions mndw-header-actions';

  actionsElement.setAttribute('role', 'group');
  actionsElement.setAttribute('aria-labelledby', title.id);

  actionsElement.hidden = true;

  const closeButton = document.createElement('button');

  closeButton.type = 'button';
  closeButton.className = 'mndw-grid-tile__close';

  const removeIcon = document.createElement('mndw-icon');

  removeIcon.setAttribute('name', 'x');
  closeButton.append(removeIcon);
  closeButton.setAttribute('aria-label', hostT('dashboard.remove-widget', {label}));

  closeButton.onclick = (event): void => {
    event.stopPropagation();
    onRemove();
  };

  element.append(title, actionsElement, closeButton);

  let manifestLabel = label;
  let currentTitle = label;
  let currentTheme = 'light';
  let activeOwner: object | undefined;
  let slotElement: HTMLElement | null = null;
  let activeActions: HeaderActions | undefined;
  let disposeMenuOverlay: (() => void) | undefined;

  const clearOwnedContent = (owner: object): void => {
    if (activeOwner !== owner) {
      return;
    }

    activeActions?.clear();
    disposeMenuOverlay?.();

    activeActions = undefined;
    disposeMenuOverlay = undefined;

    slotElement?.remove();

    slotElement = null;
    activeOwner = undefined;
  };

  return {
    element,
    title,
    closeButton,
    setTheme: (theme): void => {
      currentTheme = theme;

      if (slotElement !== null) {
        slotElement.dataset.theme = theme;
      }
    },
    setTitle: (nextTitle): void => {
      currentTitle = nextTitle || manifestLabel;
      title.textContent = currentTitle;
    },
    setManifestLabel: (nextLabel): void => {
      const usesManifestLabel = currentTitle === manifestLabel;

      manifestLabel = nextLabel;

      title.setAttribute('data-manifest-label', nextLabel);
      closeButton.setAttribute('aria-label', hostT('dashboard.remove-widget', {label: nextLabel}));
      activeActions?.refresh();

      if (usesManifestLabel) {
        currentTitle = nextLabel;
        title.textContent = nextLabel;
      }
    },
    getTitle: (): string => currentTitle,
    createMount: (fitHeight = (): void => {}): TileHeaderMount => {
      const owner = {};

      clearOwnedContent(activeOwner ?? owner);

      activeOwner = owner;

      const overlayBundle = createPluginOverlayService(pluginName, `${id}:header:${++mountSequence}`, overlayRuntime);
      const actions = createHeaderActions({
        header: element,
        actionsElement,
        focusFallback: title,
        measure: () => actionMeasurement(element, title, closeButton),
        moreLabel: (): string => hostT('dashboard.more-actions'),
        overlay: overlayBundle.service,
        describe: (actionId): string => `Widget "${pluginName}" tile action "${actionId}"`,
        describeUnknownIcon: (icon): string => `Widget "${pluginName}" uses unknown tile action icon "${icon}"`,
      });

      activeActions = actions;
      disposeMenuOverlay = overlayBundle.dispose;

      return {
        setActions: (nextActions): void => {
          if (activeOwner !== owner) {
            return;
          }

          actions.setActions(nextActions);
        },
        useHeaderSlot: (): HTMLElement => {
          if (activeOwner !== owner) {
            return document.createElement('div');
          }

          if (slotElement === null) {
            slotElement = document.createElement('div');
            slotElement.className = 'mndw-grid-tile__slot';
            slotElement.dataset.theme = currentTheme;

            element.insertBefore(slotElement, closeButton);
          }

          return slotElement;
        },
        fitHeight,
        clear: (): void => clearOwnedContent(owner),
      };
    },
  };
}
