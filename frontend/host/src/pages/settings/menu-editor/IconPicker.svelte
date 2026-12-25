<script lang="ts">
import type {MndwRadioGroup} from '@mndw/ui';
import {getHostServices} from '../../../host-services-context.js';
import {uploadIconRef} from '../../../layout/menu/menu-icon-library.js';
import {CURATED_MENU_ICONS} from '../../../layout/menu/menu-icons.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import IconUploadButton from './IconUploadButton.svelte';
import MenuIcon from './MenuIcon.svelte';

interface Props {
  /** The group's icon reference; one the picker does not list stays as it is until another choice is made. */
  value: string | undefined;
  onchange: (icon: string | undefined) => void;
}

// A radio with an empty value is ignored by the group, so "No icon" needs a value of its own. The colon keeps it from
// ever being a stored reference, so a stored value never looks like this choice.
const NO_ICON = ':none';

let {value, onchange}: Props = $props();

const menu = getHostServices().menu;
const label = $derived(hostT('settings.menu-editor.group-icon'));

function handleChange(event: Event): void {
  const choice = (event.currentTarget as MndwRadioGroup).value;

  onchange(choice === NO_ICON ? undefined : choice);
}
</script>

<div class="icon-picker">
  <span
    class="icon-picker__label"
    aria-hidden="true"
  >{label}</span>
  <div class="icon-picker__choices">
    <mndw-radio-group
      {label}
      name="group-icon"
      value={value ?? NO_ICON}
      onchange={handleChange}
    >
      <mndw-radio value={NO_ICON}>{hostT('settings.menu-editor.group-icon-none')}</mndw-radio>
      <!-- The headings only split the list for the eye: a radio group holds radios, and each icon's name says what it is. -->
      {#if menu.icons.length > 0}
        <span
          class="icon-picker__heading"
          aria-hidden="true"
        >{hostT('settings.menu-editor.icons-group-heading')}</span>
        {#each menu.icons as icon (icon.id)}
          <mndw-radio value={uploadIconRef(icon.id)}>
            <MenuIcon icon={{kind: 'upload', id: icon.id}} />
            {icon.name}
          </mndw-radio>
        {/each}
        <span
          class="icon-picker__heading"
          aria-hidden="true"
        >{hostT('settings.menu-editor.icons-set-heading')}</span>
      {/if}
      {#each CURATED_MENU_ICONS as name (name)}
        <mndw-radio value={name}>
          <MenuIcon icon={{kind: 'curated', name}} />
          {hostT(`settings.menu-editor.icon.${name}`)}
        </mndw-radio>
      {/each}
    </mndw-radio-group>
  </div>
  <IconUploadButton
    label={hostT('settings.menu-editor.icons-upload-short')}
    onuploaded={(icon) => onchange(uploadIconRef(icon.id))}
  />
</div>

<style>
.icon-picker {
  display: grid;
  gap: var(--mndw-space-1);
}

.icon-picker__label {
  color: var(--mndw-text);
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

/* A heading spans the whole row of the grid it sits in. */
.icon-picker__heading {
  grid-column: 1 / -1;
  margin-top: var(--mndw-space-1);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* The set is long: it scrolls inside the dialog instead of pushing the buttons off a short screen. */
.icon-picker__choices {
  overflow-y: auto;
  padding: var(--mndw-space-1);
  max-height: 14rem;
}

.icon-picker__choices mndw-radio-group {
  display: flex;
}

.icon-picker__choices mndw-radio-group::part(group) {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr));
  gap: var(--mndw-space-1) var(--mndw-space-2);
}
</style>
