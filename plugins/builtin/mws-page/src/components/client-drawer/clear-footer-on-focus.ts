function scrollParent(node: HTMLElement): HTMLElement | null {
  for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY;

    if (overflow === 'auto' || overflow === 'scroll') {
      return parent;
    }
  }

  return null;
}

/** Scrolls `field` clear of the footer when it lies under it; nothing moves when it does not. */
export function clearFooter(field: HTMLElement, footer: HTMLElement): void {
  // The browser's own scroll to a focused element comes first.
  requestAnimationFrame(() => {
    const scroller = scrollParent(footer);
    const box = field.getBoundingClientRect();
    const bar = footer.getBoundingClientRect();

    if (scroller !== null && box.bottom > bar.top && box.top < bar.bottom) {
      scroller.scrollBy({top: box.bottom - bar.top + 8});
    }
  });
}

/**
 * The footer lies over the content that scrolls under it, and a browser scrolls a focused field only to the edge of
 * the scroll container, which is behind the footer. A scroll margin does not help: the controls have a shadow tree, so
 * the element that is focused is not the one that carries the margin, and a scroll padding on the container would
 * also scroll the content when a button of the footer itself is focused. So a field that takes the focus and lies
 * under the footer is scrolled clear of it. Returns the function that removes the listener.
 */
export function clearFooterOnFocus(host: HTMLElement, footer: HTMLElement): () => void {
  const onFocusIn = (event: FocusEvent): void => {
    const field = event.target;

    if (!(field instanceof HTMLElement) || footer.contains(field)) {
      return;
    }

    clearFooter(field, footer);
  };

  host.addEventListener('focusin', onFocusIn);

  return () => host.removeEventListener('focusin', onFocusIn);
}
