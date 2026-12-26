import type {OverlayLayer, OverlayService} from '@mndw/sdk';

export interface TileMenuItem {
  readonly id: string;
  /** A text-only item has none and keeps the empty icon column, so the labels line up. */
  readonly icon?: string;
  readonly label: string;
  /** Draws the label in the danger color. */
  readonly danger?: boolean;
  readonly checked?: boolean;
  readonly disabled?: boolean;
}

export interface TileMenuController {
  readonly isOpen: boolean;
  containsFocus(): boolean;
  open(items: readonly TileMenuItem[], onSelect: (id: string) => void): void;
  update(items: readonly TileMenuItem[], onSelect: (id: string) => void): void;
  close(): void;
}

export function createTileMenu(
  overlay: OverlayService,
  anchor: HTMLElement,
  getLabel: () => string,
  onOpenChange: (open: boolean) => void,
): TileMenuController {
  let layer: OverlayLayer<void> | null = null;
  let menuElement: HTMLElement | null = null;
  let buttons: HTMLButtonElement[] = [];

  const close = (): void => {
    layer?.close(undefined, 'api');
  };

  const renderItems = (
    currentLayer: OverlayLayer<void>,
    menu: HTMLElement,
    items: readonly TileMenuItem[],
    onSelect: (id: string) => void,
    restoreFocus: boolean,
  ): void => {
    const focusedId = restoreFocus && menu.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.menuItemId
      : undefined;

    buttons = [];

    menu.replaceChildren();

    for (const item of items) {
      const button = document.createElement('button');
      const icon = document.createElement('mndw-icon');
      const text = document.createElement('span');
      const indicator = document.createElement('span');

      button.type = 'button';
      button.className = 'mndw-grid-tile-menu__item';

      button.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
      button.setAttribute('tabindex', '-1');

      button.dataset.menuItemId = item.id;

      if (item.checked !== undefined) {
        button.setAttribute('aria-checked', String(item.checked));
      }

      if (item.disabled === true) {
        button.setAttribute('aria-disabled', 'true');
      }

      icon.className = 'mndw-grid-tile-menu__icon';

      icon.setAttribute('aria-hidden', 'true');

      if (item.icon !== undefined) {
        icon.setAttribute('name', item.icon);
      }

      if (item.danger === true) {
        button.classList.add('mndw-grid-tile-menu__item--danger');
      }

      text.className = 'mndw-grid-tile-menu__label';
      text.textContent = item.label;
      indicator.className = 'mndw-grid-tile-menu__checked';

      indicator.setAttribute('aria-hidden', 'true');

      if (item.checked === true) {
        const check = document.createElement('mndw-icon');

        check.setAttribute('name', 'check');
        indicator.append(check);
      }

      button.append(icon, text, indicator);
      button.addEventListener(
        'click',
        (event): void => {
          event.stopPropagation();

          if (item.disabled === true) {
            return;
          }

          currentLayer.close(undefined, 'action');
          anchor.focus();
          onSelect(item.id);
        },
      );
      buttons.push(button);
      menu.append(button);
    }

    if (focusedId !== undefined) {
      (buttons.find((button) => button.dataset.menuItemId === focusedId) ?? buttons[0])?.focus();
    }
  };

  return {
    get isOpen(): boolean {
      return layer?.isOpen ?? false;
    },
    containsFocus: (): boolean => menuElement?.contains(document.activeElement) ?? false,
    open: (items, onSelect): void => {
      if (items.length === 0 || layer?.isOpen === true) {
        return;
      }

      const currentLayer = overlay.createLayer<void>({
        kind: 'popover',
        anchor: {element: anchor},
        placement: 'bottom-end',
        closeOnEscape: true,
        closeOnOutsideClick: true,
        restoreFocus: true,
      });
      const menu = document.createElement('div');

      menu.className = 'mndw-grid-tile-menu';

      menu.setAttribute('role', 'menu');
      menu.setAttribute('aria-label', getLabel());
      renderItems(currentLayer, menu, items, onSelect, false);

      menu.addEventListener(
        'keydown',
        (event): void => {
          const activeIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const currentIndex = activeIndex < 0 ? 0 : activeIndex;

          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();

            const direction = event.key === 'ArrowDown' ? 1 : -1;
            const nextIndex = (currentIndex + direction + buttons.length) % buttons.length;

            buttons[nextIndex]?.focus();

            return;
          }

          if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            buttons[event.key === 'Home' ? 0 : buttons.length - 1]?.focus();

            return;
          }

          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            buttons[currentIndex]?.click();

            return;
          }

          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            currentLayer.close(undefined, 'api');
            anchor.focus();

            return;
          }

          if (event.key === 'Tab') {
            currentLayer.close(undefined, 'api');
          }
        },
      );

      currentLayer.contentElement.append(menu);
      currentLayer.setCleanup((): void => menu.replaceChildren());
      currentLayer.onClose((): void => {
        if (layer === currentLayer) {
          layer = null;
          menuElement = null;
          buttons = [];

          onOpenChange(false);
        }
      });

      layer = currentLayer;
      menuElement = menu;

      onOpenChange(true);
      currentLayer.markReady();

      requestAnimationFrame((): void => {
        if (currentLayer.isOpen) {
          buttons[0]?.focus();
        }
      });
    },
    update: (items, onSelect): void => {
      if (items.length === 0 || layer?.isOpen !== true || menuElement === null) {
        return;
      }

      menuElement.setAttribute('aria-label', getLabel());
      renderItems(layer, menuElement, items, onSelect, true);
    },
    close,
  };
}
