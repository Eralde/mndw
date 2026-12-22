import {MNDW_ICON_NAMES, type MndwButton, type MndwTooltip} from '@mndw/ui';
import type {TileAction} from '@mndw/sdk';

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
}

interface ActionButton {
  readonly tooltip: MndwTooltip;
  readonly button: MndwButton;
  readonly icon: HTMLElement;
  action: TileAction;
}

const warnedIconNames = new Set<string>();
const ICON_NAMES: ReadonlySet<string> = new Set(MNDW_ICON_NAMES);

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

    if (actionButton.action.disabled === true) {
      return;
    }

    try {
      actionButton.action.onClick({anchor: button});
    } catch (error) {
      console.error(`[mndw] Widget "${pluginName}" tile action "${actionButton.action.id}" failed:`, error);
    }
  };
  button.append(icon);
  tooltip.append(button);
  setActionButton(actionButton, action, pluginName);

  return actionButton;
}

export function createTileHeader(options: TileHeaderOptions): TileHeader {
  const {id, pluginName, label, onRemove, hostT} = options;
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

  const clearOwnedContent = (owner: object): void => {
    if (activeOwner !== owner) {
      return;
    }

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

      return {
        setActions: (actions): void => {
          if (activeOwner !== owner) {
            return;
          }

          const focusedButton = [...buttons.entries()].find(([, item]) => item.button === document.activeElement);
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

          for (const [index, actionButton] of [...nextButtons.values()].entries()) {
            const atIndex = actionsElement.children.item(index);

            if (atIndex !== actionButton.tooltip) {
              actionsElement.insertBefore(actionButton.tooltip, atIndex);
            }
          }

          buttons.clear();

          for (const [actionId, actionButton] of nextButtons) {
            buttons.set(actionId, actionButton);
          }

          actionsElement.hidden = nextButtons.size === 0;

          if (focusedButton !== undefined) {
            const [focusedId] = focusedButton;
            const retained = nextButtons.get(focusedId);

            if (retained === undefined) {
              title.focus();
            } else {
              retained.button.focus();
            }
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
