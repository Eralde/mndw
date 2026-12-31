import {ElementRef, Injector, afterNextRender, effect, inject} from '@angular/core';

/**
 * A browser drops the focus of an element that is moved inside the page. When the order of the cards changes, the
 * card that had the focus gets it back (without scrolling). `order` returns something that changes only when the
 * order does, so a refresh that moves nothing costs nothing.
 */
export function keepEntryFocus(order: () => unknown): void {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  const injector = inject(Injector);

  effect(() => {
    order();

    const focused = host.querySelector<HTMLElement>('.entry:focus');

    if (focused === null) {
      return;
    }

    afterNextRender(
      () => {
        const lost = document.activeElement === null || document.activeElement === document.body;

        if (focused.isConnected && lost) {
          focused.focus({preventScroll: true});
        }
      },
      {injector},
    );
  });
}
