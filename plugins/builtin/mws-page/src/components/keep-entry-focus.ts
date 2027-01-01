import {DestroyRef, ElementRef, Injector, afterNextRender, effect, inject} from '@angular/core';
import {holdEntryPosition, watchTouch} from './keep-entry-scroll';

/**
 * A browser drops the focus of an element that is moved inside the page. When the order of the cards changes, the
 * card that had the focus gets it back (without scrolling); a card that moved to another list is a new element and
 * gets it by its `data-entry-id`. The cards on the screen also stay where they were (`holdEntryPosition`). `order`
 * returns something that changes only when the order does, so a refresh that moves nothing costs nothing.
 */
export function keepEntryFocus(
  order: () => unknown,
  hold: (host: HTMLElement) => () => void = holdEntryPosition,
): void {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  const injector = inject(Injector);
  const touch = watchTouch(host);

  inject(DestroyRef).onDestroy(touch.stop);

  effect(() => {
    order();

    // A finger on the list: the page is left alone, as the transition log leaves its rows.
    const restorePosition = touch.down() ? () => undefined : hold(host);
    const focused = host.querySelector<HTMLElement>('.entry:focus');
    const id = focused?.dataset['entryId'];

    afterNextRender(restorePosition, {injector});

    if (focused === null) {
      return;
    }

    afterNextRender(
      () => {
        const lost = document.activeElement === null || document.activeElement === document.body;
        // A card that moved to another group is a new element: it is found again by its id.
        const target = focused.isConnected
          ? focused
          : id === undefined
          ? null
          : host.querySelector<HTMLElement>(`[data-entry-id="${id}"]`);

        if (target !== null && lost) {
          target.focus({preventScroll: true});
        }
      },
      {injector},
    );
  });
}
