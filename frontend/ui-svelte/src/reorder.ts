import {type ReorderOptions, attachReorder} from '@mndw/ui';
import {untrack} from 'svelte';
import type {Attachment} from 'svelte/attachments';

/**
 * Attaches row reordering to your list: `<ul {@attach reorder(options)}>`.
 * Keep one options object for the list's life. The controller reads it when a move starts and finishes, so getters
 * can expose current state without making Svelte detach an active reorder session.
 * An object literal that reads reactive state creates a new attachment on each state change and ends a move in progress.
 */
export const reorder = (options: ReorderOptions): Attachment<HTMLElement> => {
  return (element) => {
    const attached = untrack(() => attachReorder(element, options));

    return () => attached.detach();
  };
};
