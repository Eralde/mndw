# Shared UI components

`@mndw/ui` provides framework-independent custom elements for common controls, charts, and tables.
Use its components for controls it provides, so plugins share a consistent visual style and
interaction behavior. The host registers the elements once because `customElements.define` is
page-global. Plugins should not call `defineMndwUi()` themselves.

The plugin package uses `@mndw/ui` and a framework wrapper. The wrappers `@mndw/ui-svelte`,
`@mndw/ui-vue`, and `@mndw/ui-angular` come from npm. The scaffold already lists the packages for its
selected framework. The host provides the shared elements at runtime. Tests running in a DOM environment can
register the elements with `@mndw/ui/testing/setup`; see the [`hello-widget` test setup](https://github.com/Eralde/mndw/blob/master/plugins/examples/hello-widget/vitest.setup.ts).

Use custom elements directly in Svelte, Vue, Angular, or vanilla code. Value elements fire native `input` and `change`
events. Other elements keep lowercase prefixed events such as `mndwsortchange`, `mndwselectionchange`, and the
`mndw-tabs` event `mndwtabchange`. Assign arrays and objects through DOM properties rather than string attributes. The
[UI component pages](/ui/) document properties, events, accessibility behavior, and styling hooks.

For example, the [Hello widget](https://github.com/Eralde/mndw/tree/master/plugins/examples/hello-widget)
uses a shared button for its backend action:

```svelte
<mndw-button
  variant="primary"
  type="button"
  disabled={state === 'loading'}
  onclick={() => void loadGreeting()}
>
  {state === 'loading' ? 'Loading…' : 'Say hello'}
</mndw-button>
```

## Two-way binding

### Vue

Vue `v-model` works with value elements. Use `.lazy` to update text fields on commit and `.number` to keep slider
values numeric. For checkbox and switch, bind `.checked` explicitly:

```vue
<script setup lang="ts">
import {ref} from 'vue';

const text = ref('');
const lazyText = ref('');
const choice = ref('first');
const level = ref(3);
const enabled = ref(false);
</script>

<template>
  <mndw-input v-model="text" />
  <mndw-input v-model.lazy="lazyText" />
  <mndw-select v-model="choice">
    <mndw-option value="first">First</mndw-option>
    <mndw-option value="second">Second</mndw-option>
  </mndw-select>
  <mndw-slider v-model.number="level" min="0" max="10" step="1" />
  <mndw-checkbox :checked="enabled" @change="enabled = $event.currentTarget.checked" />
</template>
```

For a short checkbox or switch binding, add the static `type="checkbox"` attribute and use `v-model`. Without that
attribute, `v-model` compiles but does not track `.checked`; it writes the element's form `.value` instead.

```vue
<mndw-checkbox type="checkbox" v-model="enabled" />
<mndw-switch type="checkbox" v-model="enabled" />
```

### Angular

Use `ngDefaultControl` with input, textarea, select, and slider. Import the two accessors from
`@mndw/ui-angular/forms` for checkbox/switch and segmented/radio groups:

```ts
import {MndwCheckedValueAccessor, MndwGroupValueAccessor} from '@mndw/ui-angular/forms';
```

```html
<mndw-input ngDefaultControl formControlName="name"></mndw-input>
<mndw-textarea ngDefaultControl formControlName="notes"></mndw-textarea>
<mndw-select ngDefaultControl formControlName="interface">
  <mndw-option value="wan">WAN</mndw-option>
</mndw-select>
<mndw-slider ngDefaultControl formControlName="refreshSeconds"></mndw-slider>
<mndw-checkbox formControlName="enabled"></mndw-checkbox>
<mndw-switch formControlName="active"></mndw-switch>
<mndw-segmented formControlName="interval">
  <mndw-segment value="day">Day</mndw-segment>
  <mndw-segment value="week">Week</mndw-segment>
</mndw-segmented>
<mndw-radio-group formControlName="mode">
  <mndw-radio value="auto">Automatic</mndw-radio>
  <mndw-radio value="manual">Manual</mndw-radio>
</mndw-radio-group>
```

`ngDefaultControl` can transfer a segmented or radio-group value, but it does not mark the control touched when focus
leaves the group. Use `MndwGroupValueAccessor` for touched state. `mndw-select` has a separate panel: opening it marks
an `ngDefaultControl` touched, and `updateOn: 'blur'` can lose a value committed with Tab. Keep Angular's default
`updateOn: 'change'` for select. `@angular/forms` is an optional peer of `@mndw/ui-angular`; include it in the plugin
bundle because the host does not provide it.

Without Angular forms, bind native events and handle an `Event`:

```html
<mndw-input [value]="name" (input)="onInput($event)" (change)="onChange($event)"></mndw-input>
```

```ts
import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
import {type MndwInput} from '@mndw/ui';

@Component({
  selector: 'app-name-input',
  standalone: true,
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: '<mndw-input [value]="name" (input)="onInput($event)" (change)="onChange($event)"></mndw-input>',
})
export class NameInputComponent {
  public name = '';

  public onInput(event: Event): void {
    this.name = (event.currentTarget as MndwInput).value;
  }

  public onChange(event: Event): void {
    this.name = (event.currentTarget as MndwInput).value;
  }
}
```

### Svelte

Svelte 5 does not accept `bind:value` or `bind:checked` on custom elements. Pass state as a property and update it from
native event handlers. Read state from `event.currentTarget`:

```svelte
<script lang="ts">
import type {MndwCheckbox, MndwInput} from '@mndw/ui';

let text = $state('');
let checked = $state(false);
</script>

<mndw-input
  value={text}
  oninput={(event: Event) => {
    text = (event.currentTarget as MndwInput).value;
  }}
></mndw-input>
<mndw-checkbox
  checked={checked}
  onchange={(event: Event) => {
    checked = (event.currentTarget as MndwCheckbox).checked;
  }}
></mndw-checkbox>
```

Attach handlers directly to a control and read its value from `event.currentTarget`. A listener on a wrapper also
hears bubbling events from controls it contains, including controls in `<mndw-table>` cells. For a delegated listener,
compare `event.target` with `event.currentTarget` to distinguish the wrapper from a nested control. Native `change`
events do not cross a shadow root; `input` events do.

## Table cells

Each framework wrapper adapts a framework component into a table cell renderer. These examples follow
the Svelte and Vue scaffold tests and the Angular template path.

### Svelte

```svelte
<script lang="ts">
import {column} from '@mndw/ui';
import {svelteCell} from '@mndw/ui-svelte';
import TableNameCell from './TableNameCell.svelte';

interface TableRow {
  id: string;
  name: string;
}

const nameColumn = column<TableRow>()({
  id: 'name',
  label: 'Name',
  accessor: (row) => row.name,
  renderer: svelteCell<TableRow, string>()(TableNameCell),
});
</script>
```

### Vue

```vue
<script setup lang="ts">
import {column} from '@mndw/ui';
import {vueCell} from '@mndw/ui-vue';
import TableNameCell from './TableNameCell.vue';

interface TableRow {
  id: string;
  name: string;
}

const nameColumn = column<TableRow>()({
  id: 'name',
  label: 'Name',
  accessor: (row) => row.name,
  renderer: vueCell<TableRow, string>()(TableNameCell),
});
</script>
```

### Angular

Import `MndwTableDirective` and `MndwCellDirective` in the standalone component, then declare a cell
template by column ID:

```ts
import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
import {MndwCellDirective, MndwTableDirective} from '@mndw/ui-angular';
import {type Column, column} from '@mndw/ui';

interface TableRow {
  id: string;
  name: string;
}

function isTableRow(value: unknown): value is TableRow {
  return typeof value === 'object' && value !== null && 'id' in value && 'name' in value
    && typeof value.id === 'string' && typeof value.name === 'string';
}

@Component({
  standalone: true,
  imports: [MndwTableDirective, MndwCellDirective],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-table [columns]="columns" [rows]="rows">
      <ng-template mndwCell="name" let-row>
        <span>{{ $any(row).name }}</span>
      </ng-template>
    </mndw-table>
  `,
})
export class TableExampleComponent {
  protected readonly rows: readonly TableRow[] = [{id: 'first', name: 'Alpha'}];
  protected readonly columns: Column<unknown>[] = [
    column<unknown>()({
      id: 'name',
      label: 'Name',
      accessor: (row) => isTableRow(row) ? row.name : '',
    }),
  ];
}
```

For a reusable Angular cell component, `angularCell` adapts a component to the table renderer API.

See the [UI components](/ui/) section for the component catalog, interactive examples, and API reference. Each
component page documents its properties, events, accessibility behavior, and styling hooks.
