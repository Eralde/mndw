<script lang="ts">
import type {MndwCheckbox, MndwInput} from '@mndw/ui';

interface Props {
  text?: string;
  checked?: boolean;
  onTextChange?: (value: string) => void;
  onCheckedChange?: (value: boolean) => void;
}

let {text = $bindable(''), checked = $bindable(false), onTextChange, onCheckedChange}: Props = $props();

export function updateTextFromParent(value: string): void {
  text = value;
}

export function updateCheckedFromParent(value: boolean): void {
  checked = value;
}
</script>

<mndw-input
  value={text}
  oninput={(event: Event) => {
    text = (event.currentTarget as MndwInput).value;

    onTextChange?.(text);
  }}
></mndw-input>
<mndw-checkbox
  checked={checked}
  onchange={(event: Event) => {
    checked = (event.currentTarget as MndwCheckbox).checked;

    onCheckedChange?.(checked);
  }}
></mndw-checkbox>
