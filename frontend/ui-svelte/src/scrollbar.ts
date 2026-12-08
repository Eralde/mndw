import {type ScrollbarOptions, attachScrollbar} from '@mndw/ui';
import type {Attachment} from 'svelte/attachments';

/**
 * Draws the shared mndw scrollbar on an element you own: `<div {@attach scrollbar()}>` or
 * `<nav {@attach scrollbar({overscroll: 'contain'})}>`. See `attachScrollbar` in `@mndw/ui` for what the element
 * needs (a `div`, `main`, `nav`, `section` or `aside`; layout on one plain child; the `--mndw-scrollbar-gutter`
 * variable).
 *
 * The bar is attached when the element is mounted and detached when it is removed. When state read in the options
 * changes, Svelte re-runs the attachment: the bar is detached and attached again on the same shadow root.
 */
export const scrollbar = (options: ScrollbarOptions = {}): Attachment<HTMLElement> => {
  return (element) => attachScrollbar(element, options);
};
