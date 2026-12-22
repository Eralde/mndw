<script lang="ts">
import type {MndwRadioGroup} from '@mndw/ui';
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

function changeColumns(event: Event): void {
  const value = (event.currentTarget as MndwRadioGroup).value;

  if (value !== '1' && value !== '2') {
    return;
  }

  currentColumns = Number(value) as DetailsColumns;
  onchange({detailsColumns: currentColumns});
}
</script>

<div class="settings">
  <mndw-radio-group
    label={translator.t('settings.details-columns')}
    name="details-columns"
    value={String(currentColumns)}
    onchange={changeColumns}
  >
    <mndw-radio value="1">{translator.t('settings.one')}</mndw-radio>
    <mndw-radio value="2">{translator.t('settings.two')}</mndw-radio>
  </mndw-radio-group>
</div>

<style>
.settings {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-3);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}
</style>
