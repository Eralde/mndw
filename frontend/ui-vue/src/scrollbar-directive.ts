import {type AttachedScrollbar, type ScrollbarOptions, type ScrollbarOverscroll, attachScrollbar} from '@mndw/ui';
import type {ObjectDirective} from 'vue';

interface Attachment {
  attached: AttachedScrollbar;
  /**
   * The overscroll last given to the core. `binding.oldValue` cannot stand in for it: an options object mutated in
   * place is the same object as the old value.
   */
  overscroll: ScrollbarOverscroll;
}

const attachments = new WeakMap<HTMLElement, Attachment>();

/**
 * `v-mndw-scrollbar`: draws the shared mndw scrollbar on an element you own. Write `<div v-mndw-scrollbar>` or
 * `<nav v-mndw-scrollbar="{overscroll: value}">`. See `attachScrollbar` in `@mndw/ui` for what the element needs
 * (a `div`, `main`, `nav`, `section` or `aside`; layout on one plain child; the `--mndw-scrollbar-gutter` variable).
 *
 * In `<script setup>` the import name makes it available; elsewhere register it with
 * `app.directive('mndw-scrollbar', vMndwScrollbar)` or a component's `directives`. The bar is attached on `mounted`,
 * an `overscroll` change is applied on `updated` without re-attaching, and the bar is detached on `unmounted`. Like any
 * directive it sees a change only when the component re-renders, so read the value in the template
 * (`{overscroll: value}`) rather than passing a reactive object the template does not otherwise read.
 */
export const vMndwScrollbar: ObjectDirective<HTMLElement, ScrollbarOptions | undefined> = {
  mounted: (element, binding) => {
    const overscroll = binding.value?.overscroll ?? 'auto';

    attachments.set(element, {attached: attachScrollbar(element, {overscroll}), overscroll});
  },
  updated: (element, binding) => {
    const attachment = attachments.get(element);
    const next = binding.value?.overscroll ?? 'auto';

    if (attachment && next !== attachment.overscroll) {
      attachment.overscroll = next;

      attachment.attached.setOverscroll(next);
    }
  },
  unmounted: (element) => {
    attachments.get(element)?.attached();
    attachments.delete(element);
  },
};
