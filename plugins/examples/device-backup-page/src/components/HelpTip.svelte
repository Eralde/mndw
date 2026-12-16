<script lang="ts">
interface Props {
  /** What the (?) says when it is hovered or focused; a click on the button focuses it. */
  text: string;
  /** The button's name for a screen reader: what the help is about. */
  label: string;
  testId: string;
  /** The named slot of the element that holds the (?), for one that offers a suffix. */
  inSlot?: string;
}

let {text, label, testId, inSlot}: Props = $props();
</script>

<mndw-tooltip
  {text}
  placement="bottom"
  {...inSlot === undefined ? {} : {slot: inSlot}}
  data-testid={`${testId}-tip`}
>
  <mndw-button
    class="trigger"
    variant="ghost"
    size="sm"
    aria-label={label}
    data-testid={testId}
  >?</mndw-button>
</mndw-tooltip>

<style>
/* The button's host is an inline box, so the line it sits in adds space under the visible button and the (?) rides
   high or low beside its neighbors. As a flex box it is exactly the size of the circle. */
.trigger {
  display: inline-flex;
  vertical-align: middle;
}

/* A small outlined circle. The kit's own focus ring and touch target stay on the inner button. */
.trigger::part(button) {
  box-sizing: border-box;
  width: 1.5rem;
  min-width: 1.5rem;
  height: 1.5rem;
  min-height: 1.5rem;
  padding: 0;
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: 50%;
}
</style>
