import {CUSTOM_ELEMENTS_SCHEMA, Component, signal} from '@angular/core';
import type {Column, ReorderOptions, ScrollbarOverscroll} from '@mndw/ui';
import {MndwCellDirective, MndwReorderDirective, MndwScrollbarDirective, MndwTableDirective} from '../src/index.js';

interface NodeRow {
  id: string;
  node: {name: string};
}

@Component({
  selector: 'strict-templates',
  standalone: true,
  imports: [MndwTableDirective, MndwCellDirective, MndwScrollbarDirective, MndwReorderDirective],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  template: `
    <mndw-table [columns]="columns" [rows]="rows()" rowKey="id">
      <ng-template mndwCell="name" [mndwCellRows]="rows" let-row let-value="value" let-colId="colId">
        {{ row.node.name }} / {{ value }} / {{ colId }}
      </ng-template>
    </mndw-table>
    <nav mndwScrollbar overscroll="contain"></nav>
    <div mndwScrollbar [overscroll]="overscroll()"></div>
    <section mndwScrollbar></section>
    <ul [mndwReorder]="reorderOptions"></ul>
  `,
})
export class StrictTemplatesComponent {
  public columns: Column<unknown>[] = [];
  public rows = signal<readonly NodeRow[]>([]);
  public overscroll = signal<ScrollbarOverscroll>('none');
  public reorderOptions: ReorderOptions = {onMove: () => undefined};
}
