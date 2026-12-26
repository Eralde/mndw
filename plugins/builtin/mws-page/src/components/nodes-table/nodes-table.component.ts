import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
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
import {alertCellText} from '../../domain/mws/node-alert-text';
import {nodeNamesByMac, parentHintShortText, parentHintText} from '../../domain/mws/parent-hint-text';
import type {ParentHint} from '../../domain/mws/parent-hints';
import type {MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlertsById} from '../../domain/mws/node-alerts-map';
import {DASH, formatRate, formatSpeed, formatUptime} from '../../format';
import {NodeTableColumnsStore, OPTIONAL_NODE_COLUMN_IDS} from '../../services/node-table-columns.store';
import {TRANSLATOR} from '../../tokens';
import {isWirelessBackhaul} from '../mws-graph/link-quality';
import {type NodeHintsByMac, type NodeRow, buildNodeRows, compareIpStrings, filterNodeRows} from './node-rows';

@Component({
  selector: 'mws-nodes-table',
  standalone: true,
  imports: [MndwTableDirective, MndwCellDirective],
  templateUrl: './nodes-table.component.html',
  styleUrls: ['./nodes-table.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class MwsNodesTableComponent implements OnDestroy, OnInit {
  private readonly translator = inject(TRANSLATOR);
  private readonly columnsStore = inject(NodeTableColumnsStore);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private compactObserver: ResizeObserver | null = null;

  public readonly roots = input.required<MwsNode[]>();
  public readonly alerts = input<NodeAlertsById>(new Map());
  /** Connection hints by node MAC; empty while there is no history. */
  public readonly hints = input<NodeHintsByMac>(new Map());
  public readonly nodeActivated = output<string>();
  public readonly compact = signal(false);

  protected readonly search = signal('');
  protected readonly sort = signal<SortState | null>(null);

  private readonly wideColumns = [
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

  private readonly compactColumns = [
    column<NodeRow>()({
      id: 'name',
      label: this.t('nodes.name'),
      accessor: (row) => row.node.name,
      sortable: true,
      hideable: false,
    }),
    column<NodeRow>()({
      id: 'clients',
      label: this.t('nodes.clients'),
      accessor: (row) => row.node.clients.length,
      kind: 'number',
      sortable: true,
      align: 'end',
      width: '6.75rem',
    }),
  ] as Column<unknown>[];

  protected readonly columns = computed(() => {
    return this.compact() ? this.compactColumns : this.wideColumns;
  });
  protected readonly allRows = computed(() => buildNodeRows(this.roots(), this.alerts(), this.hints()));
  private readonly names = computed(() => nodeNamesByMac(this.roots()));
  protected readonly rows = computed(() => filterNodeRows(this.allRows(), this.search()));
  protected readonly hiddenColumns = computed(() => {
    if (this.compact()) {
      return [];
    }

    return OPTIONAL_NODE_COLUMN_IDS.filter((id) => !this.columnsStore.visibleColumns().has(id));
  });

  public ngOnInit(): void {
    void this.columnsStore.load();

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const breakpoint = 40 * (rootFontSize > 0 ? rootFontSize : 16);

    this.compactObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === this.host) {
          this.compact.set(entry.contentRect.width < breakpoint);
        }
      }
    });

    this.compactObserver.observe(this.host);
  }

  public ngOnDestroy(): void {
    this.compactObserver?.disconnect();
    void this.columnsStore.flush();
  }

  protected onSearch(event: Event): void {
    this.search.set((event.currentTarget as MndwInput).value);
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

  protected secondaryText(node: MwsNode): string {
    if (!node.isOnline) {
      return this.t('nodes.offline');
    }

    if (node.isController) {
      return node.ip === null ? this.t('nodes.controller') : `${this.t('nodes.controller')} · ${node.ip}`;
    }

    return `${this.t('nodes.via')} ${node.parent?.node.name ?? DASH} · ${this.connection(node)}`;
  }

  protected alertText(row: NodeRow): string {
    return alertCellText(row.alerts, (key, values) => this.t(key, values), row.hints.length);
  }

  /** The cell shows the alerts first; the first hint takes the cell only when there is no alert. Short text only. */
  protected hintCellText(row: NodeRow): string {
    const first = row.hints[0];

    if (first === undefined) {
      return '';
    }

    const text = parentHintShortText(first, this.translator);
    const rest = row.hints.length - 1;

    return rest === 0 ? text : `${text} ${this.t('alerts.more', {count: rest})}`;
  }

  protected hintFullText(hints: readonly ParentHint[]): string {
    return hints.map((hint) => parentHintText(hint, this.names(), this.translator)).join('\n');
  }

  protected connection(node: MwsNode): string {
    const backhaul = node.backhaul;

    if (backhaul === null) {
      return DASH;
    }

    const wireless = isWirelessBackhaul(backhaul);

    const values = wireless
      ? [formatRate(this.translator, backhaul.txrate), backhaul.mode]
      : [formatSpeed(this.translator, backhaul.speed), backhaul.duplex, backhaul.portLabel];
    const present = values.filter((value) => value !== null && value !== DASH);

    return present.length === 0 ? DASH : present.join(' · ');
  }

  protected formatUptimeValue(seconds: number | null | undefined): string {
    return formatUptime(this.translator, seconds);
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
