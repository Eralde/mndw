<script lang="ts">
import type {MndwRadioGroup, MndwSwitch} from '@mndw/ui';
import type {Translator} from '@mndw/sdk/svelte';
import type {DetailsColumns, WidgetSettings} from '../model/settings.js';

let {
  settings,
  translator,
  onchange,
}: {
  settings: WidgetSettings;
  translator: Translator;
  onchange: (settings: WidgetSettings) => void;
} = $props();

// svelte-ignore state_referenced_locally
let currentColumns = $state<DetailsColumns>(settings.detailsColumns);
// svelte-ignore state_referenced_locally
let currentAskBeforeTurningOff = $state(settings.askBeforeTurningOff);

function changeColumns(event: Event): void {
  const value = (event.currentTarget as MndwRadioGroup).value;

  if (value !== '1' && value !== '2') {
    return;
  }

  currentColumns = Number(value) as DetailsColumns;

  onchange({detailsColumns: currentColumns, askBeforeTurningOff: currentAskBeforeTurningOff});
}

function changeAskBeforeTurningOff(event: Event): void {
  currentAskBeforeTurningOff = (event.currentTarget as MndwSwitch).checked;

  onchange({detailsColumns: currentColumns, askBeforeTurningOff: currentAskBeforeTurningOff});
}
</script>

<div class="settings">
  <mndw-field label={translator.t('settings.connection-details')}>
    <mndw-radio-group
      name="details-columns"
      value={String(currentColumns)}
      onchange={changeColumns}
    >
      <mndw-radio value="1">{translator.t('settings.one-column')}</mndw-radio>
      <mndw-radio value="2">{translator.t('settings.two-columns')}</mndw-radio>
    </mndw-radio-group>
  </mndw-field>
  <mndw-switch
    layout="settings-row"
    checked={currentAskBeforeTurningOff}
    onchange={changeAskBeforeTurningOff}
  >
    {translator.t('settings.ask-before-turning-off')}
  </mndw-switch>
</div>

<style>
.settings {
  display: grid;
  gap: var(--mndw-space-3);
  padding: var(--mndw-space-3);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}
</style>
