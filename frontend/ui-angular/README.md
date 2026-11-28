# @mndw/ui-angular

Angular table and forms adapters for mndw UI.

## Part of mndw

mndw is a modular web dashboard for Keenetic/Netcraze routers. Everything in it is a plugin: a dashboard widget or a full page. See [the plugin author site](https://eralde.github.io/mndw/).

## Install

`mndw create` adds this adapter to `dependencies` for Angular plugins. To add it by hand, install it in the plugin project; peer dependency: `@angular/core >=21.0.0`.

```sh
npm i @mndw/ui-angular
```

## Use

`@mndw/ui-angular` exports `MndwTableDirective`, `MndwCellDirective`, and `angularCell` for adapting Angular components or templates to the table cell lifecycle:

```ts
import {MndwCellDirective, MndwTableDirective} from '@mndw/ui-angular';
import {CUSTOM_ELEMENTS_SCHEMA, Component} from '@angular/core';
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
export class TableComponent {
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

## Read on

See the [table adapter guide](https://eralde.github.io/mndw/guides/ui-components#angular) and [UI components overview](https://eralde.github.io/mndw/ui/).

## Forms

`@mndw/ui-angular/forms` provides value accessors for Angular reactive forms and `ngModel`. Import
`@angular/forms` in the plugin; the host does not provide it.

Use `ngDefaultControl` with text fields, select, and slider:

```html
<mndw-input ngDefaultControl formControlName="name"></mndw-input>
<mndw-textarea ngDefaultControl formControlName="notes"></mndw-textarea>
<mndw-select ngDefaultControl formControlName="interface">
  <mndw-option value="wan">WAN</mndw-option>
</mndw-select>
<mndw-slider ngDefaultControl formControlName="refreshSeconds"></mndw-slider>
```

Import `MndwCheckedValueAccessor` for checkbox and switch controls:

```ts
import {MndwCheckedValueAccessor} from '@mndw/ui-angular/forms';

@Component({
  standalone: true,
  imports: [ReactiveFormsModule, MndwCheckedValueAccessor],
  template: `
    <mndw-checkbox formControlName="enabled">Enabled</mndw-checkbox>
    <mndw-switch formControlName="active">Active</mndw-switch>
  `,
})
export class SettingsForm {}
```

Import `MndwGroupValueAccessor` for segmented and radio groups. `ngDefaultControl` can read their changes, but it
does not mark them touched when focus leaves because focus stays on their light-DOM items.

```ts
import {MndwGroupValueAccessor} from '@mndw/ui-angular/forms';
```

`mndw-select` has two known limitations until [the select forms work](https://eralde.github.io/mndw/guides/ui-components#angular)
lands: opening its panel marks an `ngDefaultControl` as touched, and `updateOn: 'blur'` can lose a value committed
with Tab. Keep Angular's default `updateOn: 'change'` to avoid the lost commit; there is no workaround yet for
`touched` changing when the panel opens.
