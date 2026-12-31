import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  type OnDestroy,
  type OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {
  type Column,
  type MndwColumnVisibilityChangeDetail,
  type MndwInput,
  type MndwSortChangeDetail,
  type SortState,
  column,
} from '@mndw/ui';
import {MndwCellDirective, MndwTableDirective} from '@mndw/ui-angular';
import {nodeNamesByMac, parentHintText} from '../../domain/mws/parent-hint-text';
import type {ParentHint} from '../../domain/mws/parent-hints';
import type {MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlertsById} from '../../domain/mws/node-alerts-map';
import {DASH, formatUptime} from '../../format';
import {NodeTableColumnsStore, OPTIONAL_NODE_COLUMN_IDS} from '../../services/node-table-columns.store';
import {TRANSLATOR} from '../../tokens';
import {keepEntryFocus} from '../keep-entry-focus';
import {narrowView} from '../narrow-view';
import {backhaulLinkValues} from '../mws-graph/link-quality';
import {
  DEFAULT_NODE_ORDER,
  FEW_NODES,
  NODE_ORDERS,
  type NodeOrder,
  buildNodeCard,
  nodeAlertText,
  nodeHintText,
  orderNodeRows,
} from './node-cards';
import {type NodeHintsByMac, type NodeRow, buildNodeRows, compareIpStrings, filterNodeRows} from './node-rows';

@Component({
  selector: 'mws-nodes-table',
  standalone: true,
  imports: [MndwTableDirective, MndwCellDirective],
  templateUrl: './nodes-table.component.html',
  styleUrls: ['./nodes-table.component.scss', '../entry-cards.scss', '../status-dot.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  host: {'[class.narrow]': 'narrow()'},
})
export class MwsNodesTableComponent implements OnDestroy, OnInit {
  private readonly translator = inject(TRANSLATOR);
  private readonly columnsStore = inject(NodeTableColumnsStore);

  public readonly roots = input.required<MwsNode[]>();
  public readonly alerts = input<NodeAlertsById>(new Map());
  /** Connection hints by node MAC; empty while there is no history. */
  public readonly hints = input<NodeHintsByMac>(new Map());
  public readonly nodeActivated = output<string>();
  /** True while the list is narrow enough for cards instead of the table. */
  public readonly narrow = narrowView();

  protected readonly search = signal('');
  protected readonly sort = signal<SortState | null>(null);
  protected readonly orders = NODE_ORDERS;
  /**
   * The order of the cards. The table keeps its own sorting: it has columns the list has no order for, and a column
   * the person sorted by stays as it was when the screen gets narrow and wide again.
   */
  protected readonly order = signal<NodeOrder>(DEFAULT_NODE_ORDER);
  /** Set once the person has touched the search or the order, so that they do not vanish under the finger. */
  protected readonly toolsUsed = signal(false);

  protected readonly columns = [
    column<NodeRow>()({
      id: 'name',
      label: this.t('nodes.name'),
      accessor: (row) => row.node.name,
      sortable: true,
      hideable: false,
      width: '300px',
      sticky: 'start',
    }),
    column<NodeRow>()({
      id: 'alert',
      label: this.t('nodes.alert'),
      accessor: (row) => row.alerts.length + row.hints.length,
      kind: 'number',
      sortable: true,
    }),
    column<NodeRow>()({
      id: 'clients',
      label: this.t('nodes.clients'),
      accessor: (row) => row.node.clients.length,
      kind: 'number',
      sortable: true,
    }),
    column<NodeRow>()({
      id: 'uptime',
      label: this.t('nodes.uptime'),
      accessor: (row) => row.node.system?.uptime ?? null,
      kind: 'number',
      sortable: true,
    }),
    column<NodeRow>()({
      id: 'ip',
      label: this.t('nodes.ip'),
      accessor: (row) => row.node.ip,
      sortable: true,
      comparator: (a, b) => compareIpStrings(a ?? '', b ?? ''),
    }),
    column<NodeRow>()({
      id: 'via',
      label: this.t('nodes.via'),
      accessor: (row) => row.node.parent?.node.name ?? null,
      sortable: true,
    }),
    column<NodeRow>()({
      id: 'connection',
      label: this.t('nodes.connection'),
      accessor: (row) => this.connection(row.node),
    }),
    column<NodeRow>()({
      id: 'firmware',
      label: this.t('nodes.firmware'),
      accessor: (row) => {
        const fw = row.node.fw;

        if (fw === null) {
          return null;
        }

        return row.node.fwUpdateAvailable && row.node.fwAvailable !== null && row.node.fwAvailable !== fw
          ? this.t('nodes.firmware-available', {current: fw, available: row.node.fwAvailable})
          : fw;
      },
      sortable: true,
      nowrap: true,
    }),
  ] as Column<unknown>[];

  protected readonly allRows = computed(() => buildNodeRows(this.roots(), this.alerts(), this.hints()));
  private readonly names = computed(() => nodeNamesByMac(this.roots()));
  protected readonly rows = computed(() => filterNodeRows(this.allRows(), this.search()));
  protected readonly hiddenColumns = computed(() => {
    return OPTIONAL_NODE_COLUMN_IDS.filter((id) => !this.columnsStore.visibleColumns().has(id));
  });

  /** What the cards show: the rows that match the search, in the chosen order. */
  private readonly orderedRows = computed(() => orderNodeRows(this.rows(), this.order()));
  protected readonly cards = computed(() => this.orderedRows().map((row) => buildNodeCard(row, this.translator)));
  /** A short list needs neither; once the person has touched them they stay. */
  protected readonly showTools = computed(() => this.allRows().length > FEW_NODES || this.toolsUsed());

  public constructor() {
    // The ids in their order: the text of a card changing does not move any card. The wide table needs no cards.
    const cardOrder = computed(() => {
      return this.narrow()
        ? this.cards().map((card) => card.id)
          .join('\n')
        : '';
    });

    keepEntryFocus(cardOrder);
  }

  public ngOnInit(): void {
    void this.columnsStore.load();
  }

  public ngOnDestroy(): void {
    void this.columnsStore.flush();
  }

  protected onSearch(event: Event): void {
    this.search.set((event.currentTarget as MndwInput).value);
  }

  protected onOrderChange(event: Event): void {
    this.order.set((event.currentTarget as unknown as {value: NodeOrder}).value);
  }

  protected onSortChange(event: Event): void {
    const sort = (event as CustomEvent<MndwSortChangeDetail>).detail.sort;

    this.sort.set(sort);
  }

  protected onVisibilityChange(event: Event): void {
    const hidden = new Set((event as CustomEvent<MndwColumnVisibilityChangeDetail>).detail.hidden);

    for (const id of OPTIONAL_NODE_COLUMN_IDS) {
      const visible = !hidden.has(id);

      if (this.columnsStore.visibleColumns().has(id) !== visible) {
        this.columnsStore.setVisible(id, visible);
      }
    }

    const sort = this.sort();

    if (sort !== null && sort.columnId !== 'name' && hidden.has(sort.columnId)) {
      this.sort.set(null);
    }
  }

  protected activateNode(id: string): void {
    this.nodeActivated.emit(id);
  }

  protected alertText(row: NodeRow): string {
    return nodeAlertText(row, (key, values) => this.t(key, values));
  }

  /** The cell shows the alerts first; the first hint takes the cell only when there is no alert. Short text only. */
  protected hintCellText(row: NodeRow): string {
    return nodeHintText(row, this.translator);
  }

  protected hintFullText(hints: readonly ParentHint[]): string {
    return hints.map((hint) => parentHintText(hint, this.names(), this.translator)).join('\n');
  }

  protected connection(node: MwsNode): string {
    const values = node.backhaul === null ? [] : backhaulLinkValues(this.translator, node.backhaul);

    return values.length === 0 ? DASH : values.join(' · ');
  }

  protected formatUptimeValue(seconds: number | null | undefined): string {
    return formatUptime(this.translator, seconds);
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
