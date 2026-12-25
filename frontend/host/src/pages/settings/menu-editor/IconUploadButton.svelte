<script lang="ts">
import {getHostServices} from '../../../host-services-context.js';
import type {UploadedMenuIcon} from '../../../layout/menu/menu-icon-library.js';
import {MENU_LIMITS} from '../../../layout/menu/menu-layout.js';
import type {IconUploadProblem} from '../../../layout/menu/menu-store.svelte.js';
import type {SvgIconRefusal} from '../../../layout/menu/svg-icon-check.js';
import {hostT} from '../../../services/host-i18n.svelte.js';

interface Props {
  label: string;
  /** Called with the icon the library holds now, also when it held the same file already. */
  onuploaded?: (icon: UploadedMenuIcon) => void;
}

const T = 'settings.menu-editor.';

// The reasons with a text of their own; every other refusal is "parts an icon cannot use".
const REASON_KEYS: Partial<Record<SvgIconRefusal, string>> = {
  'too-large': 'icon-error.too-large',
  'not-utf8': 'icon-error.not-utf8',
  'not-xml': 'icon-error.not-xml',
  'not-svg': 'icon-error.not-svg',
  'no-viewbox': 'icon-error.no-viewbox',
};

let {label, onuploaded}: Props = $props();

const menu = getHostServices().menu;
const noteId = $props.id();

let input = $state<HTMLInputElement>();
let busy = $state(false);
let error = $state('');

const full = $derived(menu.icons.length >= MENU_LIMITS.maxIcons);
const disabled = $derived(busy || full || menu.iconsState !== 'ready');

function message(problem: IconUploadProblem): string {
  switch (problem.kind) {
    case 'not-svg-file':
    case 'name-invalid':
      return hostT(`${T}icon-error.${problem.kind}`);
    case 'name-too-long':
      return hostT(`${T}icon-error.name-too-long`, {max: MENU_LIMITS.maxIconNameLength});
    case 'full':
      return hostT(`${T}icons-full`);
    case 'refused':
      return hostT(`${T}${(problem.reason && REASON_KEYS[problem.reason]) ?? 'icon-error.unsupported'}`);
    case 'rejected':
      return hostT(`${T}icon-rejected`, {message: problem.message});
    case 'unreachable':
      return hostT(`${T}icon-unreachable`);
  }
}

async function handleChange(): Promise<void> {
  const file = input?.files?.[0];

  // Cleared, so picking the same file again after fixing it is a change too.
  if (input !== undefined) {
    input.value = '';
  }

  if (file === undefined) {
    return;
  }

  busy = true;
  error = '';

  const result = await menu.uploadIcon(file);

  busy = false;

  if (result.ok) {
    onuploaded?.(result.icon);
  } else {
    error = message(result.problem);
  }
}
</script>

<div class="icon-upload">
  <div class="icon-upload__row">
    <mndw-button
      variant="secondary"
      {disabled}
      aria-describedby={full ? noteId : undefined}
      onclick={() => input?.click()}
    >
      {label}
    </mndw-button>
    <!-- Only the button opens it; the input is never shown or focused. -->
    <input
      bind:this={input}
      type="file"
      accept=".svg,image/svg+xml"
      tabindex="-1"
      hidden
      onchange={() => void handleChange()}
    />
    {#if busy}
      <mndw-spinner label={hostT(`${T}saving`)}></mndw-spinner>
    {/if}
  </div>
  <!-- Always in the page, so a screen reader announces the note when it fills in. -->
  <div
    id={noteId}
    role="status"
  >
    {#if full}
      <p class="icon-upload__note">{hostT(`${T}icons-full`)}</p>
    {/if}
  </div>
  {#if error !== ''}
    <mndw-status-notice tone="error">{error}</mndw-status-notice>
  {/if}
</div>

<style>
.icon-upload {
  display: grid;
  gap: var(--mndw-space-2);
  justify-items: start;
}

.icon-upload__row {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
}

.icon-upload__note {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.icon-upload mndw-status-notice {
  justify-self: stretch;
}
</style>
