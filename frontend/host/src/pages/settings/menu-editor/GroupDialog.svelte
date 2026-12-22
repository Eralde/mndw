<script lang="ts">
import {untrack} from 'svelte';
import {
  type GroupInput,
  type GroupTitleProblem,
  MENU_LIMITS,
  checkGroupTitle,
} from '../../../layout/menu/menu-layout.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import IconPicker from './IconPicker.svelte';

interface Props {
  /** The title to start from; empty for a new group. */
  title: string;
  /** The icon to start from; `undefined` is "no icon". A reference the picker does not list is kept until another is chosen. */
  icon: string | undefined;
  close: (result: GroupInput | undefined) => void;
}

const PROBLEM_KEYS: Record<GroupTitleProblem, string> = {
  'empty': 'settings.menu-editor.group-title-required',
  'too-long': 'settings.menu-editor.group-title-too-long',
  'control-characters': 'settings.menu-editor.group-title-control-characters',
  'malformed': 'settings.menu-editor.group-title-malformed',
};

let {title: initialTitle, icon: initialIcon, close}: Props = $props();
let title = $state(untrack(() => initialTitle));
let icon = $state(untrack(() => initialIcon));
// An error shows after the first try to save, then follows the text.
let checked = $state(false);

const error = $derived.by(() => {
  const check = checkGroupTitle(title);

  if (!checked || check.ok) {
    return '';
  }

  return hostT(PROBLEM_KEYS[check.problem], {max: MENU_LIMITS.maxTitleLength});
});

function save(): void {
  const check = checkGroupTitle(title);

  checked = true;

  if (check.ok) {
    close({title: check.title, icon});
  }
}

function handleInput(event: Event): void {
  title = (event.currentTarget as HTMLInputElement).value;
}

function handleKeydown(event: KeyboardEvent): void {
  // Enter that confirms an IME candidate is not a request to save.
  if (event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    save();
  }
}
</script>

<div class="menu-group-dialog">
  <!-- Enter in the field saves, as in a form; the wrapper only listens, it is not a control. -->
  <div
    role="presentation"
    onkeydown={handleKeydown}
  >
    <mndw-field
      label={hostT('settings.menu-editor.group-title')}
      {error}
    >
      <mndw-input
        name="group-title"
        autocomplete="off"
        data-overlay-initial-focus=""
        value={title}
        invalid={error !== ''}
        oninput={handleInput}
      >
      </mndw-input>
    </mndw-field>
  </div>
  <IconPicker
    value={icon}
    onchange={(choice) => (icon = choice)}
  />
  <div class="menu-group-dialog__actions">
    <mndw-button
      variant="secondary"
      onclick={() => close(undefined)}
    >
      {hostT('common.cancel')}
    </mndw-button>
    <mndw-button
      variant="primary"
      onclick={save}
    >
      {hostT('common.save')}
    </mndw-button>
  </div>
</div>

<style>
.menu-group-dialog {
  display: grid;
  min-width: min(26rem, calc(100vw - 2rem));
  gap: var(--mndw-space-4);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.menu-group-dialog__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
