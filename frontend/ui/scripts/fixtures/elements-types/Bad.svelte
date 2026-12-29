<script lang="ts">
import type {} from '@mndw/ui-svelte';

const onChange = (event: Event): void => {
  console.log(event);
};
</script>

<mndw-button variant="primarry">Save</mndw-button>
<mndw-button varient="primary">Save</mndw-button>
<mndw-tabs onmndwtabchnage={onChange}></mndw-tabs>
<mndw-switch
  checked="yes"
  onchange={onChange}
></mndw-switch>
