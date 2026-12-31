import type {PageAction, PageHeaderPlacement} from '@mndw/sdk';
import {
  type HeaderActions,
  type HeaderActionsMeasurement,
  createHeaderActions,
} from '../header-actions/header-actions.js';
import {type OverlayRuntime, createPluginOverlayService} from '../services/overlay/overlay-manager.svelte.js';
import {clearPageTitleOverride, setPageTitleOverride} from './page-title.svelte.js';

export interface PageContextHost {
  setTitle(title: string): void;
  setActions(actions: readonly PageAction[]): void;
  useHeaderSlot(placement: PageHeaderPlacement): HTMLElement;
  clear(): void;
}

export interface PageHeader {
  setTheme(theme: string): void;
  createMount(pluginName: string): PageContextHost;
  dispose(): void;
}

export interface CreatePageHeaderOptions {
  header: HTMLElement;
  title: HTMLHeadingElement;
  afterTitle: HTMLElement;
  end: HTMLElement;
  hostT: (key: string) => string;
  overlayRuntime: OverlayRuntime;
}

export interface PageHeaderMeasurementInput {
  headerWidth: number;
  titleWidth: number;
  afterTitleWidth?: number;
  headerGapPx: number;
  actionGapPx: number;
}

export function calculatePageHeaderMeasurement(input: PageHeaderMeasurementInput): HeaderActionsMeasurement | null {
  if (input.headerWidth <= 0) {
    return null;
  }

  const afterTitleWidth = input.afterTitleWidth ?? 0;
  const leadWidth = Math.min(
    input.titleWidth + (afterTitleWidth > 0 ? input.headerGapPx + afterTitleWidth : 0),
    input.headerWidth * 0.6,
  );

  return {
    availablePx: Math.max(0, input.headerWidth - leadWidth - input.headerGapPx),
    gapPx: input.actionGapPx,
  };
}

function naturalTitleWidth(title: HTMLElement): number {
  const range = title.ownerDocument.createRange();
  const whiteSpace = title.style.whiteSpace;

  range.selectNodeContents(title);

  // Measured on one line: the lines of a wrapped title are shorter than the title, so the actions would take the room
  // it needs and it would stay wrapped.
  title.style.whiteSpace = 'nowrap';

  const widths = typeof range.getClientRects === 'function'
    ? [...range.getClientRects()].map((rect) => rect.width)
    : [];
  const width = widths.length > 0
    ? Math.max(...widths)
    : typeof range.getBoundingClientRect === 'function'
    ? range.getBoundingClientRect().width
    : 0;

  title.style.whiteSpace = whiteSpace;

  return width;
}

function cssLengthPx(value: string, fallback: number, element: HTMLElement): number {
  const numeric = Number.parseFloat(value);

  if (!Number.isFinite(numeric)) {
    return fallback;
  }

  if (value.endsWith('rem')) {
    return numeric * (Number.parseFloat(getComputedStyle(element.ownerDocument.documentElement).fontSize) || 16);
  }

  if (value.endsWith('em')) {
    return numeric * (Number.parseFloat(getComputedStyle(element).fontSize) || 16);
  }

  return numeric;
}

// In a narrow header the status of the page has a line of its own (`flex-basis: 100%` of the stylesheet, by the width of
// the header alone): it takes no room from the line of the title, which is the line of the actions. The style is read,
// not the place of the box, so that what the actions leave does not decide where the status stands.
function standsOnItsOwnLine(afterTitle: HTMLElement): boolean {
  return getComputedStyle(afterTitle).flexBasis === '100%';
}

function pageMeasurement(
  header: HTMLElement,
  title: HTMLElement,
  afterTitle: HTMLElement,
  afterTitleSlot: HTMLElement | null,
  actionsElement: HTMLElement,
): HeaderActionsMeasurement | null {
  const headerStyle = getComputedStyle(header);
  const actionsStyle = getComputedStyle(actionsElement);
  const afterTitleWidth = standsOnItsOwnLine(afterTitle) ? 0 : afterTitleSlot?.getBoundingClientRect().width ?? 0;

  return calculatePageHeaderMeasurement({
    headerWidth: header.getBoundingClientRect().width,
    titleWidth: naturalTitleWidth(title),
    afterTitleWidth,
    headerGapPx: cssLengthPx(headerStyle.columnGap || headerStyle.gap, 8, header),
    actionGapPx: cssLengthPx(actionsStyle.columnGap || actionsStyle.gap, 6, actionsElement),
  });
}

let pageHeaderSequence = 0;

export function createPageHeader(options: CreatePageHeaderOptions): PageHeader {
  const {header, title, afterTitle, end, hostT, overlayRuntime} = options;
  let currentTheme = 'light';
  let activeOwner: object | undefined;
  let activePluginName: string | undefined;
  let afterTitleSlot: HTMLElement | null = null;
  let endSlot: HTMLElement | null = null;
  let actionsElement: HTMLElement | null = null;
  let actions: HeaderActions | undefined;
  let disposeMenuOverlay: (() => void) | undefined;
  let currentActions: readonly PageAction[] = [];

  if (title.id === '') {
    title.id = `mndw-page-title-${++pageHeaderSequence}`;
  }

  const refreshMeasurement = (): void => {
    actions?.setActions(currentActions);
  };
  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver(() => refreshMeasurement());
  const titleObserver = typeof MutationObserver === 'undefined'
    ? null
    : new MutationObserver(() => refreshMeasurement());

  resizeObserver?.observe(header);
  resizeObserver?.observe(afterTitle);
  titleObserver?.observe(title, {childList: true, characterData: true, subtree: true});
  titleObserver?.observe(afterTitle, {childList: true, characterData: true, subtree: true});

  const clearOwnedContent = (owner: object): void => {
    if (activeOwner !== owner) {
      return;
    }

    actions?.clear();
    disposeMenuOverlay?.();

    actions = undefined;
    disposeMenuOverlay = undefined;

    actionsElement?.remove();
    afterTitleSlot?.remove();
    endSlot?.remove();

    actionsElement = null;
    afterTitleSlot = null;
    endSlot = null;
    currentActions = [];
    activeOwner = undefined;

    if (activePluginName !== undefined) {
      clearPageTitleOverride(activePluginName);
    }

    activePluginName = undefined;
  };

  const createActionGroup = (ownerPluginName: string): void => {
    if (actionsElement !== null) {
      return;
    }

    actionsElement = header.ownerDocument.createElement('div');
    actionsElement.className = 'mndw-page-frame__actions mndw-header-actions';

    actionsElement.setAttribute('role', 'group');
    actionsElement.setAttribute('aria-labelledby', title.id);

    actionsElement.hidden = true;

    end.append(actionsElement);

    const overlayBundle = createPluginOverlayService(
      ownerPluginName,
      `${ownerPluginName}:page-header:${++pageHeaderSequence}`,
      overlayRuntime,
    );

    actions = createHeaderActions({
      header,
      actionsElement,
      focusFallback: title,
      iconOnlyAtNarrowWidth: true,
      bordered: true,
      measure: () => pageMeasurement(header, title, afterTitle, afterTitleSlot, actionsElement as HTMLElement),
      moreLabel: (): string => hostT('dashboard.more-actions'),
      overlay: overlayBundle.service,
      describe: (actionId): string => `Page "${ownerPluginName}" header action "${actionId}"`,
      describeUnknownIcon: (icon): string => `Page "${ownerPluginName}" header action uses unknown icon "${icon}"`,
    });
    disposeMenuOverlay = overlayBundle.dispose;
  };

  return {
    setTheme: (theme): void => {
      currentTheme = theme;

      if (afterTitleSlot !== null) {
        afterTitleSlot.dataset.theme = theme;
      }

      if (endSlot !== null) {
        endSlot.dataset.theme = theme;
      }
    },
    createMount: (ownerPluginName): PageContextHost => {
      const owner = {};

      clearOwnedContent(activeOwner ?? owner);

      activeOwner = owner;
      activePluginName = ownerPluginName;

      return {
        setTitle: (nextTitle): void => {
          if (activeOwner !== owner) {
            return;
          }

          if (nextTitle === '') {
            clearPageTitleOverride(ownerPluginName);
          } else {
            setPageTitleOverride(ownerPluginName, nextTitle);
          }
        },
        setActions: (nextActions): void => {
          if (activeOwner !== owner) {
            return;
          }

          createActionGroup(ownerPluginName);

          currentActions = nextActions;

          actions?.setActions(nextActions);
        },
        useHeaderSlot: (placement): HTMLElement => {
          if (activeOwner !== owner) {
            return document.createElement('div');
          }

          if (placement === 'after-title') {
            if (afterTitleSlot === null) {
              afterTitleSlot = header.ownerDocument.createElement('div');
              afterTitleSlot.className = 'mndw-page-frame__slot mndw-page-frame__slot--after-title';
              afterTitleSlot.dataset.theme = currentTheme;

              afterTitle.append(afterTitleSlot);
            }

            return afterTitleSlot;
          }

          if (endSlot === null) {
            endSlot = header.ownerDocument.createElement('div');
            endSlot.className = 'mndw-page-frame__slot mndw-page-frame__slot--end';
            endSlot.dataset.theme = currentTheme;

            end.append(endSlot);
          }

          return endSlot;
        },
        clear: (): void => clearOwnedContent(owner),
      };
    },
    dispose: (): void => {
      if (activeOwner !== undefined) {
        clearOwnedContent(activeOwner);
      }

      resizeObserver?.disconnect();
      titleObserver?.disconnect();
    },
  };
}
