import {type CellContext, type CellRenderer, type Column, DETAIL_COL_ID} from './table-types.js';

export interface CellEntry<Row> {
  readonly slotId: string;
  readonly node: HTMLElement;
  readonly renderer: CellRenderer<Row>;
  readonly rendererFactory: (() => CellRenderer<Row>) | undefined;
  readonly rowKey: string;
  readonly colId: string;
}

export class CellRegistry<Row> {
  private readonly entries = new Map<string, Map<string, CellEntry<Row>>>();
  private readonly nodeRowKeys = new WeakMap<Node, string>();
  private readonly host: HTMLElement;
  private nextSlotId = 1;

  constructor(host: HTMLElement) {
    this.host = host;
  }

  public reconcile(
    rows: Row[],
    resolveKey: (row: Row) => string,
    columns: Column<Row>[],
    visibleColumnIds: ReadonlySet<string>,
    readValue: (column: Column<Row>, row: Row) => unknown,
    expandedKeys: ReadonlySet<string> = new Set(),
    expandedRenderer?: () => CellRenderer<Row>,
  ): void {
    const desired = new Map<string, Set<string>>();

    for (const row of rows) {
      this.reconcileRow(
        row,
        resolveKey(row),
        columns,
        visibleColumnIds,
        readValue,
        desired,
        expandedKeys,
        expandedRenderer,
      );
    }

    this.pruneRemoved(desired);
  }

  private markDesired(desired: Map<string, Set<string>>, rowKey: string, colId: string): void {
    let cols = desired.get(rowKey);

    if (cols === undefined) {
      cols = new Set<string>();

      desired.set(rowKey, cols);
    }

    cols.add(colId);
  }

  private reconcileRow(
    row: Row,
    rowKey: string,
    columns: Column<Row>[],
    visibleColumnIds: ReadonlySet<string>,
    readValue: (column: Column<Row>, row: Row) => unknown,
    desired: Map<string, Set<string>>,
    expandedKeys: ReadonlySet<string>,
    expandedRenderer: (() => CellRenderer<Row>) | undefined,
  ): void {
    let colMap = this.entries.get(rowKey);

    if (colMap === undefined) {
      colMap = new Map<string, CellEntry<Row>>();

      this.entries.set(rowKey, colMap);
    }

    for (const column of columns) {
      if (column.renderer === undefined || !visibleColumnIds.has(column.id)) {
        continue;
      }

      this.markDesired(desired, rowKey, column.id);

      const existing = colMap.get(column.id);
      const context: CellContext<Row> = {
        node: existing?.node ?? document.createElement('div'),
        row,
        value: readValue(column, row),
        colId: column.id,
      };

      if (existing?.rendererFactory === column.renderer) {
        existing.renderer.update(context);

        continue;
      }

      if (existing !== undefined) {
        existing.renderer.destroy();
        existing.node.remove();
      }

      const renderer = column.renderer();
      const node = context.node;

      node.setAttribute('slot', `mc-${this.nextSlotId++}`);
      this.host.appendChild(node);

      const entry: CellEntry<Row> = {
        slotId: node.getAttribute('slot') ?? '',
        node,
        renderer,
        rendererFactory: column.renderer,
        rowKey,
        colId: column.id,
      };

      renderer.mount({node, row, value: context.value, colId: column.id});
      colMap.set(column.id, entry);
      this.nodeRowKeys.set(node, rowKey);
    }

    if (expandedRenderer !== undefined && expandedKeys.has(rowKey)) {
      this.markDesired(desired, rowKey, DETAIL_COL_ID);

      const existing = colMap.get(DETAIL_COL_ID);
      const context: CellContext<Row> = {
        node: existing?.node ?? document.createElement('div'),
        row,
        value: row,
        colId: DETAIL_COL_ID,
      };

      if (existing?.rendererFactory === expandedRenderer) {
        existing.renderer.update(context);
      } else {
        if (existing !== undefined) {
          existing.renderer.destroy();
          existing.node.remove();
        }

        const renderer = expandedRenderer();
        const node = context.node;

        node.setAttribute('slot', `mc-${this.nextSlotId++}`);
        this.host.appendChild(node);
        renderer.mount({node, row, value: row, colId: DETAIL_COL_ID});
        colMap.set(
          DETAIL_COL_ID,
          {
            slotId: node.getAttribute('slot') ?? '',
            node,
            renderer,
            rendererFactory: expandedRenderer,
            rowKey,
            colId: DETAIL_COL_ID,
          },
        );
        this.nodeRowKeys.set(node, rowKey);
      }
    }
  }

  private pruneRemoved(desired: ReadonlyMap<string, ReadonlySet<string>>): void {
    for (const [rowKey, colMap] of this.entries) {
      const desiredCols = desired.get(rowKey);

      for (const [colId, entry] of colMap) {
        if (!desiredCols?.has(colId)) {
          entry.renderer.destroy();
          entry.node.remove();
          this.nodeRowKeys.delete(entry.node);
          colMap.delete(colId);
        }
      }

      if (colMap.size === 0) {
        this.entries.delete(rowKey);
      }
    }
  }

  public getSlotId(rowKey: string, colId: string): string | undefined {
    return this.entries.get(rowKey)?.get(colId)?.slotId;
  }

  public getRowKeyForNode(node: Node): string | undefined {
    for (let current: Node | null = node; current !== null; current = current.parentNode) {
      const rowKey = this.nodeRowKeys.get(current);

      if (rowKey !== undefined) {
        return rowKey;
      }
    }

    return undefined;
  }

  public drain(): void {
    for (const colMap of this.entries.values()) {
      for (const entry of colMap.values()) {
        entry.renderer.destroy();
        entry.node.remove();
        this.nodeRowKeys.delete(entry.node);
      }
    }

    this.entries.clear();
  }
}
