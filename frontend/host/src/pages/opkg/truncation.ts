import type {Attachment} from 'svelte/attachments';

/**
 * Reports whether an element's text is cut off, now and whenever its size or text changes. A cut-off text needs a
 * hint with the full value, and the element needs keyboard focus so the hint also opens by keyboard and by tap;
 * text that fits needs neither.
 */
export function watchTruncation(onChange: (truncated: boolean) => void): Attachment<HTMLElement> {
  return (element) => {
    const check = (): void => {
      onChange(element.scrollWidth > element.clientWidth);
    };

    check();

    // Hosts without ResizeObserver or MutationObserver keep the check made on mount.
    const resizeObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(check);
    const mutationObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(check);

    resizeObserver?.observe(element);
    mutationObserver?.observe(element, {characterData: true, childList: true, subtree: true});

    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  };
}
