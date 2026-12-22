import {MNDW_ICON_NAMES, type MndwButton, type MndwTooltip} from '@mndw/ui';
import type {TileAction} from '@mndw/sdk';
import {type OverlayRuntime, createPluginOverlayService} from '../services/overlay/overlay-manager.svelte.js';
import {type TileMenuController, type TileMenuItem, createTileMenu} from './tile-menu.js';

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

interface ActionButton {
  readonly tooltip: MndwTooltip;
  readonly button: MndwButton;
  readonly icon: HTMLElement;
  action: TileAction;
}

const warnedIconNames = new Set<string>();
const ICON_NAMES: ReadonlySet<string> = new Set(MNDW_ICON_NAMES);
let mountSequence = 0;

export function splitTileActions(options: {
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

function actionMeasurement(header: HTMLElement, title: HTMLElement, closeButton: HTMLElement): {
  availablePx: number;
  buttonPx: number;
  gapPx: number;
} | null {
  const headerWidth = header.getBoundingClientRect().width;

  if (headerWidth <= 0) {
    return null;
  }

  const headerStyle = getComputedStyle(header);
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
  const titleMinWidth = cssLengthPx(titleStyle.minWidth, 48, title);
  const buttonPx = cssLengthPx(headerStyle.getPropertyValue('--mndw-tile-action-size'), 28, header);
  const gapPx = cssLengthPx(actionsStyle.gap || actionsStyle.columnGap, 2, header);

  return {availablePx: headerWidth - closeWidth - closeMargin - titleMinWidth, buttonPx, gapPx};
}

function invokeAction(action: TileAction, anchor: HTMLElement, pluginName: string): void {
  if (action.disabled === true) {
    return;
  }

  try {
    action.onClick({anchor});
  } catch (error) {
    console.error(`[mndw] Widget "${pluginName}" tile action "${action.id}" failed:`, error);
  }
}

function setActionButton(actionButton: ActionButton, action: TileAction, pluginName: string): void {
  const {button, icon, tooltip} = actionButton;
  const iconName = ICON_NAMES.has(action.icon) ? action.icon : 'circle-question-mark';

  if (iconName !== action.icon) {
    const warningKey = `${pluginName}\u0000${action.icon}`;

    if (!warnedIconNames.has(warningKey)) {
      warnedIconNames.add(warningKey);
      console.warn(`[mndw] Widget "${pluginName}" uses unknown tile action icon "${action.icon}".`);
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

function createActionButton(action: TileAction, pluginName: string): ActionButton {
  const tooltip = document.createElement('mndw-tooltip');

  const button = document.createElement('mndw-button');
  const icon = document.createElement('mndw-icon');
  const actionButton: ActionButton = {tooltip, button, icon, action};

  button.type = 'button';
  button.onclick = (event): void => {
    event.stopPropagation();
    invokeAction(actionButton.action, button, pluginName);
  };
  button.append(icon);
  tooltip.append(button);
  setActionButton(actionButton, action, pluginName);

  return actionButton;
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

  actionsElement.className = 'mndw-grid-tile__actions';
  actionsElement.setAttribute('role', 'group');
  actionsElement.setAttribute('aria-labelledby', title.id);
  actionsElement.hidden = true;

  const moreTooltip = document.createElement('mndw-tooltip');
  const moreButton = document.createElement('mndw-button');
  const moreIcon = document.createElement('mndw-icon');

  moreButton.type = 'button';
  moreButton.className = 'mndw-grid-tile__more';
  moreButton.variant = 'ghost';
  moreButton.size = 'sm';
  moreButton.setAttribute('aria-label', hostT('dashboard.more-actions'));
  moreButton.setAttribute('aria-haspopup', 'menu');
  moreButton.setAttribute('aria-expanded', 'false');
  moreIcon.setAttribute('name', 'ellipsis');
  moreIcon.setAttribute('aria-hidden', 'true');
  moreButton.append(moreIcon);
  moreTooltip.text = hostT('dashboard.more-actions');
  moreTooltip.append(moreButton);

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
  let activeMenu: TileMenuController | undefined;
  let disposeMenuOverlay: (() => void) | undefined;
  let resizeHandler = (): void => {};
  const resizeObserver = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver((): void => resizeHandler());

  const clearOwnedContent = (owner: object): void => {
    if (activeOwner !== owner) {
      return;
    }

    activeMenu?.close();
    disposeMenuOverlay?.();
    activeMenu = undefined;
    disposeMenuOverlay = undefined;
    resizeObserver?.disconnect();
    resizeHandler = (): void => {};
    moreButton.onclick = null;
    moreTooltip.remove();
    actionsElement.replaceChildren();
    actionsElement.hidden = true;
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
      moreButton.setAttribute('aria-label', hostT('dashboard.more-actions'));
      moreTooltip.text = hostT('dashboard.more-actions');

      if (usesManifestLabel) {
        currentTitle = nextLabel;
        title.textContent = nextLabel;
      }
    },
    getTitle: (): string => currentTitle,
    createMount: (fitHeight = (): void => {}): TileHeaderMount => {
      const owner = {};
      const buttons = new Map<string, ActionButton>();

      clearOwnedContent(activeOwner ?? owner);
      activeOwner = owner;

      const overlayBundle = createPluginOverlayService(pluginName, `${id}:header:${++mountSequence}`, overlayRuntime);
      const menu = createTileMenu(
        overlayBundle.service,
        moreButton,
        (): string => hostT('dashboard.more-actions'),
        (open): void => moreButton.setAttribute('aria-expanded', String(open)),
      );
      let overflowActions: ActionButton[] = [];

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
          invokeAction(action, moreButton, pluginName);
        }
      };

      activeMenu = menu;
      disposeMenuOverlay = overlayBundle.dispose;

      const renderActions = (): number => {
        if (activeOwner !== owner) {
          return 0;
        }

        const measurement = actionMeasurement(element, title, closeButton);
        const inlineCount = measurement === null
          ? buttons.size
          : splitTileActions({count: buttons.size, ...measurement});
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
          title.focus();
        } else if (focusedAction !== undefined && [...buttons.values()].indexOf(focusedAction) >= inlineCount) {
          moreButton.focus();
        } else if (focusedMore && overflowActions.length === 0) {
          title.focus();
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
          if (activeOwner !== owner) {
            return;
          }

          const focusedButton = [...buttons.entries()].find(([, item]) => item.button === document.activeElement);
          const focusedMore = moreButton === document.activeElement;
          const menuHadFocus = menu.containsFocus();

          const nextButtons = new Map<string, ActionButton>();

          for (const action of actions) {
            const existing = buttons.get(action.id);
            const actionButton = existing ?? createActionButton(action, pluginName);

            setActionButton(actionButton, action, pluginName);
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
            resizeObserver?.observe(element);
          }

          const inlineCount = renderActions();

          if (menu.isOpen) {
            menu.update(getMenuItems(), selectMenuItem);
          }

          if (menuHadFocus && overflowActions.length === 0) {
            title.focus();
          }

          if (focusedButton !== undefined) {
            const [focusedId] = focusedButton;
            const retained = nextButtons.get(focusedId);
            const retainedIndex = [...nextButtons.keys()].indexOf(focusedId);

            if (retained === undefined || retainedIndex >= inlineCount) {
              (overflowActions.length > 0 ? moreButton : title).focus();
            } else {
              retained.button.focus();
            }
          } else if (focusedMore) {
            (overflowActions.length > 0 ? moreButton : title).focus();
          }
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
