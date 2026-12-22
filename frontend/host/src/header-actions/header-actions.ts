import {MNDW_ICON_NAMES, type MndwButton, type MndwTooltip} from '@mndw/ui';
import type {OverlayService, TileAction} from '@mndw/sdk';
import {type TileMenuItem, createTileMenu} from '../dashboard/tile-menu.js';

export interface HeaderActionsMeasurement {
  readonly availablePx: number;
  readonly buttonPx: number;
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
  action: TileAction;
}

const warnedIcons = new Set<string>();
const ICON_NAMES: ReadonlySet<string> = new Set(MNDW_ICON_NAMES);

export function splitHeaderActions(options: {
  count: number;
  availablePx: number;
  buttonPx: number;
  gapPx: number;
}): number {
  const {count, availablePx, buttonPx, gapPx} = options;
  const actionCount = Math.max(0, Math.floor(count));

  if (actionCount === 0) {
    return 0;
  }

  const fullWidth = actionCount * buttonPx + Math.max(0, actionCount - 1) * gapPx;

  if (fullWidth <= availablePx) {
    return actionCount;
  }

  for (let inlineCount = actionCount - 1; inlineCount >= 0; inlineCount -= 1) {
    const widthWithMore = (inlineCount + 1) * buttonPx + inlineCount * gapPx;

    if (widthWithMore <= availablePx) {
      return inlineCount;
    }
  }

  return 0;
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
  options: Pick<HeaderActionsOptions, 'describeUnknownIcon'>,
): void {
  const {button, icon, tooltip} = actionButton;
  const iconName = ICON_NAMES.has(action.icon) ? action.icon : 'circle-question-mark';

  if (iconName !== action.icon) {
    const warning = options.describeUnknownIcon(action.icon);

    if (!warnedIcons.has(warning)) {
      warnedIcons.add(warning);
      console.warn(`[mndw] ${warning}.`);
    }
  }

  button.variant = action.pressed === undefined ? 'ghost' : 'raised';
  button.size = 'sm';
  button.disabled = action.disabled ?? false;
  button.setAttribute('aria-label', action.label);
  button.toggleAttribute('aria-pressed', action.pressed !== undefined);

  if (action.pressed !== undefined) {
    button.setAttribute('aria-pressed', String(action.pressed));
  }

  icon.setAttribute('name', iconName);
  tooltip.text = action.label;
  actionButton.action = action;
}

function createActionButton(
  action: TileAction,
  options: Pick<HeaderActionsOptions, 'describe' | 'describeUnknownIcon'>,
): ActionButton {
  const tooltip = document.createElement('mndw-tooltip');

  const button = document.createElement('mndw-button');
  const icon = document.createElement('mndw-icon');
  const actionButton: ActionButton = {tooltip, button, icon, action};

  button.type = 'button';
  button.onclick = (event): void => {
    event.stopPropagation();
    invokeAction(actionButton.action, button, options.describe);
  };
  button.append(icon);
  tooltip.append(button);
  setActionButton(actionButton, action, options);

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
  moreButton.className = 'mndw-grid-tile__more';
  moreButton.variant = 'ghost';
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

  const getMenuItems = (): TileMenuItem[] =>
    overflowActions.map(({action, icon}) => ({
      id: action.id,
      icon: icon.getAttribute('name') ?? 'circle-question-mark',
      label: action.label,
      ...(action.pressed === undefined ? {} : {checked: action.pressed}),
      ...(action.disabled === undefined ? {} : {disabled: action.disabled}),
    }));

  const selectMenuItem = (actionId: string): void => {
    const action = buttons.get(actionId)?.action;

    if (action !== undefined) {
      invokeAction(action, moreButton, describe);
    }
  };

  const renderActions = (): number => {
    if (!active) {
      return 0;
    }

    const measurement = measure();
    const inlineCount = measurement === null
      ? buttons.size
      : splitHeaderActions({count: buttons.size, ...measurement});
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

  resizeHandler = (): void => {
    const focusedAction = [...buttons.values()].find(({button}) => button === document.activeElement);
    const focusedMore = moreButton === document.activeElement;
    const menuHadFocus = menu.containsFocus();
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

      const focusedButton = [...buttons.entries()].find(([, item]) => item.button === document.activeElement);
      const focusedMore = moreButton === document.activeElement;
      const menuHadFocus = menu.containsFocus();

      const nextButtons = new Map<string, ActionButton>();

      for (const action of actions) {
        const existing = buttons.get(action.id);
        const actionButton = existing ?? createActionButton(action, options);

        setActionButton(actionButton, action, options);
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
      resizeObserver?.disconnect();
      resizeHandler = (): void => {};
      moreButton.onclick = null;
      moreTooltip.remove();
      actionsElement.replaceChildren();
      actionsElement.hidden = true;
    },
  };
}
