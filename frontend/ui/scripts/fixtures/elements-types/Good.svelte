<script lang="ts">
import type {Column, MndwRowActivateDetail} from '@mndw/ui';
import type {} from '@mndw/ui-svelte';

interface Row {
  id: string;
  label: string;
}

const columns: Column<Row>[] = [{id: 'label', label: 'Label', accessor: 'label'}];
const rows: Row[] = [{id: 'one', label: 'One'}];
let busy = $state(false);
const onRowActivate = (event: CustomEvent<MndwRowActivateDetail>): void => {
  console.log(event.detail.key);
};
</script>

<mndw-field label="Actions">
  <mndw-button
    variant={busy ? 'primary' : 'ghost'}
    disabled
    form="settings-form"
    class="action"
    slot="actions"
    aria-busy={busy}
  >
    Save
  </mndw-button>
</mndw-field>
<mndw-table
  {columns}
  {rows}
  rowKey="id"
  row-key="id"
  virtual
  overscan="20"
  onmndwrowactivate={onRowActivate}
></mndw-table>
