import {type AttachedReorder, type ReorderOptions, attachReorder} from '@mndw/ui';
import type {ObjectDirective} from 'vue';

const attachments = new WeakMap<HTMLElement, AttachedReorder>();

/**
 * `v-mndw-reorder`: attaches row reordering to a list. Bind the options object with
 * `<ul v-mndw-reorder="options">` and give its rows the `data-mndw-reorder-*` attributes.
 * In `<script setup>` the import name registers it; elsewhere use `app.directive('mndw-reorder', vMndwReorder)`.
 * The controller attaches on `mounted`, updates its options on `updated` without re-attaching, and detaches on
 * `unmounted`.
 */
export const vMndwReorder: ObjectDirective<HTMLElement, ReorderOptions> = {
  mounted: (element, binding) => {
    attachments.set(element, attachReorder(element, binding.value));
  },
  updated: (element, binding) => {
    attachments.get(element)?.update(binding.value);
  },
  unmounted: (element) => {
    attachments.get(element)?.detach();
    attachments.delete(element);
  },
};
