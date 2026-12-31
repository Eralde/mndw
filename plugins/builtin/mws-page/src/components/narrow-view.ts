import {DestroyRef, ElementRef, type WritableSignal, inject, signal} from '@angular/core';

/** The width, in rem, under which a list of this page uses its narrow (phone) view. */
export const NARROW_VIEW_REM = 40;

/**
 * True while the component is narrower than the narrow-view width. Call it where the component is built (a field
 * initializer). It follows the component's own width, not the window's, so a side menu that takes room counts.
 *
 * A hidden tab panel reports a width of 0. That is not a narrow screen, so it changes nothing: the view the list had
 * stays, and opening the tab does not draw one view and then the other. Until the first measurement the width of the
 * window decides: a component is never wider than the window, so on a phone a hidden list is narrow from the start.
 */
export function narrowView(): WritableSignal<boolean> {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  if (typeof ResizeObserver === 'undefined') {
    return signal(false);
  }

  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const breakpoint = NARROW_VIEW_REM * (rootFontSize > 0 ? rootFontSize : 16);
  const narrow = signal(window.innerWidth < breakpoint);

  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      if (entry.target === host && entry.contentRect.width > 0) {
        narrow.set(entry.contentRect.width < breakpoint);
      }
    }
  });

  observer.observe(host);
  inject(DestroyRef).onDestroy(() => observer.disconnect());

  return narrow;
}
