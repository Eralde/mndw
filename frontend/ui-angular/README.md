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

`MndwScrollbarDirective` draws the shared mndw scrollbar on an element you own:

```ts
import {Component} from '@angular/core';
import {MndwScrollbarDirective} from '@mndw/ui-angular';

@Component({
  standalone: true,
  imports: [MndwScrollbarDirective],
  template: `<nav class="menu" mndwScrollbar overscroll="contain">...</nav>`,
})
export class MenuComponent {}
```

## Read on

See the [table adapter guide](https://eralde.github.io/mndw/guides/ui-components#table-cells-angular) and [UI components overview](https://eralde.github.io/mndw/ui/).

## Forms

`@mndw/ui-angular/forms` provides value accessors for Angular reactive forms and `ngModel`. Import
`@angular/forms` in the plugin; the host does not provide it.

Use `ngDefaultControl` with input, textarea, and slider:

```html
<mndw-input ngDefaultControl formControlName="name"></mndw-input>
<mndw-textarea ngDefaultControl formControlName="notes"></mndw-textarea>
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

Import `MndwSelectValueAccessor` for select. It marks the control touched when focus leaves the select, not when the
panel opens, and supports `updateOn: 'blur'`. Drop `ngDefaultControl` from `<mndw-select>` when importing the accessor:

```ts
import {MndwSelectValueAccessor} from '@mndw/ui-angular/forms';

@Component({
  standalone: true,
  imports: [ReactiveFormsModule, MndwSelectValueAccessor],
  template: `
    <mndw-select formControlName="interface">
      <mndw-option value="wan">WAN</mndw-option>
    </mndw-select>
  `,
})
export class InterfaceForm {}
```
