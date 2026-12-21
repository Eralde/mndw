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

  if (value !== 'one' && value !== 'two') {
    return;
  }

  currentColumns = value;
  onchange({detailsColumns: value});
}
</script>

<mndw-radio-group
  label={translator.t('settings.detailsColumns')}
  value={currentColumns}
  onchange={changeColumns}
>
  <mndw-radio value="one">{translator.t('settings.oneColumn')}</mndw-radio>
  <mndw-radio value="two">{translator.t('settings.twoColumns')}</mndw-radio>
</mndw-radio-group>
