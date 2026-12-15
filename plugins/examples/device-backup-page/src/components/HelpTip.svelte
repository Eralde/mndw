<script lang="ts">
interface Props {
  /** What the (?) says when it is hovered or focused; a click on the button focuses it. */
  text: string;
  /** The button's name for a screen reader: what the help is about. */
  label: string;
  testId: string;
}

let {text, label, testId}: Props = $props();
</script>

<mndw-tooltip
  {text}
  placement="bottom"
  data-testid={`${testId}-tip`}
>
  <mndw-button
    variant="ghost"
    size="sm"
    aria-label={label}
    data-testid={testId}
  >?</mndw-button>
</mndw-tooltip>
