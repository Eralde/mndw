import {MNDW_ICON_NAMES, type MndwButton, type MndwTooltip} from '@mndw/ui';
import type {OverlayService, TileAction} from '@mndw/sdk';
import {type TileMenuItem, createTileMenu} from '../dashboard/tile-menu.js';
import {mobileMediaQuery} from '../layout/breakpoint.js';

export interface HeaderActionsMeasurement {
  /** The header's free width for the group: the "⋯" button and the inline buttons share it. */
  readonly availablePx: number;
  readonly gapPx: number;
}

export interface HeaderActionsOptions {
  /** The element whose size drives the inline/overflow split. */
  readonly header: HTMLElement;
  /** The `role="group"` container that holds the inline buttons. */
  readonly actionsElement: HTMLElement;
  /** Takes focus when the focused button or the open menu disappears. */
  readonly focusFallback: HTMLElement;
  /** `null` means the header can't be measured (detached, hidden): every action stays inline. */
  readonly measure: () => HeaderActionsMeasurement | null;
  /** Page headers can hide icon-action labels on narrow viewports; tile headers keep their requested labels. */
  readonly iconOnlyAtNarrowWidth?: boolean;
  /** Page headers draw their buttons with a border so each one shows where it can be tapped; tiles stay borderless. */
  readonly bordered?: boolean;
  readonly moreLabel: () => string;
  readonly overlay: OverlayService;
  /** The start of a log line about one action, for example `Widget "x" tile action "id"`. The module adds `[mndw] `. */
  readonly describe: (actionId: string) => string;
  /**
   * The start of the warning about an icon name the host doesn't know, for example
   * `Widget "x" uses unknown tile action icon "i"`. The module adds `[mndw] ` and the final period, and warns once per
   * text, so a tile and a page of one plugin each warn.
   */
  readonly describeUnknownIcon: (icon: string) => string;
}

export interface HeaderActions {
  setActions(actions: readonly TileAction[]): void;
  /** Re-reads the "more" label, which follows the host language. */
  refresh(): void;
  clear(): void;
}

interface ActionButton {
  readonly tooltip: MndwTooltip;
  readonly button: MndwButton;
  readonly icon: HTMLElement;
  readonly text: HTMLElement;
  action: TileAction;
  /** Measured after the last `setActions`; 0 until the header could be measured. */
  widthPx: number;
}

const warnedIcons = new Set<string>();
const ICON_NAMES: ReadonlySet<string> = new Set(MNDW_ICON_NAMES);

/**
 * How many leading buttons stay inline. When not all fit, the "⋯" button and one more gap must fit too, so the last
 * buttons go into the menu first. With equal widths this is the answer for one shared button size.
 */
export function splitHeaderActions(options: {
  widths: readonly number[];
  availablePx: number;
  morePx: number;
  gapPx: number;
}): number {
  const {widths, availablePx, morePx, gapPx} = options;

  if (widths.length === 0) {
    return 0;
  }

  const sum = (count: number): number => widths.slice(0, count).reduce((total, width) => total + width, 0);

  if (sum(widths.length) + (widths.length - 1) * gapPx <= availablePx) {
    return widths.length;
  }

  for (let inlineCount = widths.length - 1; inlineCount >= 0; inlineCount -= 1) {
    if (sum(inlineCount) + inlineCount * gapPx + morePx <= availablePx) {
      return inlineCount;
    }
  }

  return 0;
}

function resolveIconName(icon: string): string {
  return ICON_NAMES.has(icon) ? icon : 'circle-question-mark';
}

function invokeAction(
  action: TileAction,
  anchor: HTMLElement,
  describe: HeaderActionsOptions['describe'],
): void {
  if (action.disabled === true) {
    return;
  }

  try {
    action.onClick({anchor});
  } catch (error) {
    console.error(`[mndw] ${describe(action.id)} failed:`, error);
  }
}

function setActionButton(
  actionButton: ActionButton,
  action: TileAction,
  options: Pick<HeaderActionsOptions, 'describeUnknownIcon' | 'bordered'>,
  iconOnlyAtNarrowWidth = false,
): void {
  const {button, icon, text, tooltip} = actionButton;
  const showLabel = iconOnlyAtNarrowWidth
    ? action.icon === undefined
    : action.showLabel ?? action.icon === undefined;

  if (action.icon === undefined) {
    icon.remove();
  } else {
    const iconName = resolveIconName(action.icon);

    if (iconName !== action.icon) {
      const warning = options.describeUnknownIcon(action.icon);

      if (!warnedIcons.has(warning)) {
        warnedIcons.add(warning);
        console.warn(`[mndw] ${warning}.`);
      }
    }

    icon.setAttribute('name', iconName);

    if (button.firstElementChild !== icon) {
      button.prepend(icon);
    }
  }

  // A bordered button keeps its variant when pressed: the pressed look of `secondary` is drawn by `aria-pressed`.
  button.variant = options.bordered === true ? 'secondary' : action.pressed === undefined ? 'ghost' : 'raised';
  button.size = 'sm';
  button.disabled = action.disabled ?? false;

  button.toggleAttribute('aria-pressed', action.pressed !== undefined);
  button.toggleAttribute('data-label-visible', showLabel);

  if (action.danger === true) {
    button.setAttribute('data-tone', 'danger');
  } else {
    button.removeAttribute('data-tone');
  }

  if (action.pressed !== undefined) {
    button.setAttribute('aria-pressed', String(action.pressed));
  }

  // A visible label is the button's name; an aria-label or a tooltip would only repeat it.
  if (showLabel) {
    text.textContent = action.label;

    if (button.lastElementChild !== text) {
      button.append(text);
    }

    button.removeAttribute('aria-label');

    tooltip.text = '';
  } else {
    text.remove();
    button.setAttribute('aria-label', action.label);

    tooltip.text = action.label;
  }

  actionButton.action = action;
}

function createActionButton(
  action: TileAction,
  options: Pick<HeaderActionsOptions, 'describe' | 'describeUnknownIcon' | 'bordered'>,
  iconOnlyAtNarrowWidth: boolean,
): ActionButton {
  const tooltip = document.createElement('mndw-tooltip');

  const button = document.createElement('mndw-button');
  const icon = document.createElement('mndw-icon');
  const text = document.createElement('span');
  const actionButton: ActionButton = {tooltip, button, icon, text, action, widthPx: 0};

  text.className = 'mndw-header-action__label';

  button.type = 'button';
  button.onclick = (event): void => {
    event.stopPropagation();
    invokeAction(actionButton.action, button, options.describe);
  };

  tooltip.append(button);
  setActionButton(actionButton, action, options, iconOnlyAtNarrowWidth);

  return actionButton;
}

/**
 * Draws a header's actions for one owner: the inline buttons, the "⋯" button and its menu, and the layout rules that
 * keep focus somewhere sensible when buttons move into the menu or disappear.
 */
export function createHeaderActions(options: HeaderActionsOptions): HeaderActions {
  const {header, actionsElement, focusFallback, measure, moreLabel, overlay, describe} = options;
  const buttons = new Map<string, ActionButton>();
  const moreTooltip = document.createElement('mndw-tooltip');
  const moreButton = document.createElement('mndw-button');
  const moreIcon = document.createElement('mndw-icon');

  moreButton.type = 'button';
  moreButton.className = 'mndw-header-actions__more';
  moreButton.variant = options.bordered === true ? 'secondary' : 'ghost';
  moreButton.size = 'sm';

  moreButton.setAttribute('aria-label', moreLabel());
  moreButton.setAttribute('aria-haspopup', 'menu');
  moreButton.setAttribute('aria-expanded', 'false');
  moreIcon.setAttribute('name', 'ellipsis');
  moreIcon.setAttribute('aria-hidden', 'true');
  moreButton.append(moreIcon);

  moreTooltip.text = moreLabel();

  moreTooltip.append(moreButton);

  const menu = createTileMenu(
    overlay,
    moreButton,
    moreLabel,
    (open): void => moreButton.setAttribute('aria-expanded', String(open)),
  );
  let overflowActions: ActionButton[] = [];
  let active = true;
  let resizeHandler = (): void => {};
  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver((): void => resizeHandler());
  const narrowWidth = options.iconOnlyAtNarrowWidth === true && typeof window.matchMedia === 'function'
    ? mobileMediaQuery()
    : null;
  // A coarse pointer makes the icon buttons larger, which no `setActions` call announces.
  const coarsePointer = typeof window.matchMedia === 'function' ? window.matchMedia('(pointer: coarse)') : null;
  let iconOnlyAtNarrowWidth = options.iconOnlyAtNarrowWidth === true && narrowWidth?.matches === true;
  let morePx = 0;
  let widthsStale = true;
  let watching = false;
  let remeasureQueued = false;
  const onPointerChange = (): void => {
    widthsStale = true;

    resizeHandler();
  };
  const onNarrowWidthChange = (): void => resizeHandler();

  const watch = (on: boolean): void => {
    if (on === watching) {
      return;
    }

    watching = on;

    if (on) {
      coarsePointer?.addEventListener('change', onPointerChange);
      narrowWidth?.addEventListener('change', onNarrowWidthChange);
    } else {
      coarsePointer?.removeEventListener('change', onPointerChange);
      narrowWidth?.removeEventListener('change', onNarrowWidthChange);
    }
  };

  const getMenuItems = (): TileMenuItem[] =>
    overflowActions.map(({action}) => ({
      id: action.id,
      ...(action.icon === undefined ? {} : {icon: resolveIconName(action.icon)}),
      label: action.label,
      ...(action.danger === true ? {danger: true} : {}),
      ...(action.pressed === undefined ? {} : {checked: action.pressed}),
      ...(action.disabled === undefined ? {} : {disabled: action.disabled}),
    }));

  const selectMenuItem = (actionId: string): void => {
    const action = buttons.get(actionId)?.action;

    if (action !== undefined) {
      invokeAction(action, moreButton, describe);
    }
  };

  // Puts every button and the "⋯" button into the group so each has a box, then reads their widths. False when one has
  // no width (a hidden or detached header), so the caller keeps everything inline and tries again later.
  const measureWidths = (): boolean => {
    actionsElement.hidden = false;

    for (const {tooltip} of buttons.values()) {
      if (tooltip.parentElement !== actionsElement) {
        actionsElement.append(tooltip);
      }
    }

    if (moreTooltip.parentElement !== actionsElement) {
      actionsElement.append(moreTooltip);
    }

    for (const actionButton of buttons.values()) {
      actionButton.widthPx = actionButton.button.getBoundingClientRect().width;
    }

    morePx = moreButton.getBoundingClientRect().width;

    return morePx > 0 && [...buttons.values()].every(({widthPx}) => widthPx > 0);
  };

  // A button created in this pass has no box until its elements render, which is a microtask later. Measuring again
  // then still happens before paint. Once per `setActions`, so a header that is really hidden can't loop.
  const remeasureAfterRender = (): void => {
    if (remeasureQueued) {
      return;
    }

    remeasureQueued = true;

    const pending = [
      moreTooltip,
      moreButton,
      ...[...buttons.values()].flatMap(({tooltip, button}) => [tooltip, button]),
    ]
      .map((element) => element.updateComplete);

    void Promise.all(pending).then((): void => {
      if (active) {
        resizeHandler();
      }
    });
  };

  const renderActions = (): number => {
    if (!active) {
      return 0;
    }

    const measurement = measure();

    if (measurement !== null && widthsStale) {
      if (measureWidths()) {
        widthsStale = false;
      } else {
        remeasureAfterRender();
      }
    }

    const inlineCount = measurement === null || widthsStale
      ? buttons.size
      : splitHeaderActions({
        widths: [...buttons.values()].map(({widthPx}) => widthPx),
        availablePx: measurement.availablePx,
        morePx,
        gapPx: measurement.gapPx,
      });
    const nextOverflow = [...buttons.values()].slice(inlineCount);
    const overflowChanged = nextOverflow.map(({action}) => action.id).join('\u0000')
      !== overflowActions.map(({action}) => action.id).join('\u0000');

    if (menu.isOpen && overflowChanged) {
      menu.close();
      moreButton.setAttribute('aria-expanded', 'false');
    }

    overflowActions = nextOverflow;

    const inlineButtons = [...buttons.values()].slice(0, inlineCount).map(({tooltip}) => tooltip);
    const inlineSet = new Set(inlineButtons);

    for (const [index, tooltip] of inlineButtons.entries()) {
      const current = actionsElement.children.item(index);

      if (current !== tooltip) {
        actionsElement.insertBefore(tooltip, current);
      }
    }

    for (const child of [...actionsElement.children]) {
      if (child !== moreTooltip && !inlineSet.has(child as MndwTooltip)) {
        child.remove();
      }
    }

    if (overflowActions.length > 0) {
      if (actionsElement.lastElementChild !== moreTooltip) {
        actionsElement.append(moreTooltip);
      }
    } else {
      moreTooltip.remove();
    }

    actionsElement.hidden = buttons.size === 0;

    return inlineCount;
  };

  const syncIconOnlyMode = (): void => {
    const nextMode = options.iconOnlyAtNarrowWidth === true && narrowWidth?.matches === true;

    if (nextMode === iconOnlyAtNarrowWidth) {
      return;
    }

    iconOnlyAtNarrowWidth = nextMode;

    for (const actionButton of buttons.values()) {
      setActionButton(actionButton, actionButton.action, options, iconOnlyAtNarrowWidth);
    }

    widthsStale = true;
    remeasureQueued = false;
  };

  resizeHandler = (): void => {
    const focusedAction = [...buttons.values()].find(({button}) => button === document.activeElement);
    const focusedMore = moreButton === document.activeElement;
    const menuHadFocus = menu.containsFocus();

    syncIconOnlyMode();

    const inlineCount = renderActions();

    if (menuHadFocus && overflowActions.length === 0) {
      focusFallback.focus();
    } else if (focusedAction !== undefined && [...buttons.values()].indexOf(focusedAction) >= inlineCount) {
      moreButton.focus();
    } else if (focusedMore && overflowActions.length === 0) {
      focusFallback.focus();
    }
  };

  moreButton.onclick = (event): void => {
    event.stopPropagation();

    if (menu.isOpen) {
      menu.close();
      moreButton.setAttribute('aria-expanded', 'false');

      return;
    }

    menu.open(getMenuItems(), selectMenuItem);
  };

  return {
    setActions: (actions): void => {
      if (!active) {
        return;
      }

      syncIconOnlyMode();

      const focusedButton = [...buttons.entries()].find(([, item]) => item.button === document.activeElement);
      const focusedMore = moreButton === document.activeElement;
      const menuHadFocus = menu.containsFocus();

      const nextButtons = new Map<string, ActionButton>();

      for (const action of actions) {
        const existing = buttons.get(action.id);
        const actionButton = existing ?? createActionButton(action, options, iconOnlyAtNarrowWidth);

        setActionButton(actionButton, action, options, iconOnlyAtNarrowWidth);
        nextButtons.set(action.id, actionButton);
      }

      for (const [actionId, actionButton] of buttons) {
        if (!nextButtons.has(actionId)) {
          actionButton.tooltip.remove();
        }
      }

      buttons.clear();

      for (const [actionId, actionButton] of nextButtons) {
        buttons.set(actionId, actionButton);
      }

      widthsStale = true;
      remeasureQueued = false;

      watch(nextButtons.size > 0);

      if (nextButtons.size === 0) {
        resizeObserver?.disconnect();
      } else {
        resizeObserver?.observe(header);
      }

      const inlineCount = renderActions();

      if (menu.isOpen) {
        menu.update(getMenuItems(), selectMenuItem);
      }

      if (menuHadFocus && overflowActions.length === 0) {
        focusFallback.focus();
      }

      if (focusedButton !== undefined) {
        const [focusedId] = focusedButton;
        const retained = nextButtons.get(focusedId);
        const retainedIndex = [...nextButtons.keys()].indexOf(focusedId);

        if (retained === undefined || retainedIndex >= inlineCount) {
          (overflowActions.length > 0 ? moreButton : focusFallback).focus();
        } else {
          retained.button.focus();
        }
      } else if (focusedMore) {
        (overflowActions.length > 0 ? moreButton : focusFallback).focus();
      }
    },
    refresh: (): void => {
      if (!active) {
        return;
      }

      moreButton.setAttribute('aria-label', moreLabel());

      moreTooltip.text = moreLabel();
    },
    clear: (): void => {
      if (!active) {
        return;
      }

      active = false;

      menu.close();
      watch(false);
      resizeObserver?.disconnect();

      resizeHandler = (): void => {};
      moreButton.onclick = null;

      moreTooltip.remove();
      actionsElement.replaceChildren();

      actionsElement.hidden = true;
    },
  };
}
