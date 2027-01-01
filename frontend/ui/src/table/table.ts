import {LitElement, type PropertyDeclarations, css, html, nothing} from 'lit';
import {repeat} from 'lit/directives/repeat.js';
import {getMndwUiText} from '../i18n.js';
import {composedContains, deepActiveElement, focusWithinWithRetry, tabbableElements} from '../focus.js';
import {LocaleController} from '../locale-controller.js';
import {type UiLayer, getOverlayProvider} from '../overlay.js';
import {type AttachedReorder, attachReorder} from '../reorder/reorder.js';
import {ScrollbarController} from '../scroll-area/scrollbar-controller.js';
import {focusRing, hostTypography, neutralDotColor, surfaceHover, touchTarget} from '../styles/base.js';
import {CellRegistry} from './table-cells.js';
import {type FocusChainEntry, resolveFocusedRowKey} from './table-focus.js';
import {
  type TableGeometryProvider,
  type TableMeasurementTarget,
  createDomTableGeometryProvider,
  lookupTableMeasurementTarget,
  registerTableMeasurementTarget,
} from './table-geometry.js';
import {describePinnedOverflow, pinnedWidthToPx} from './table-pinned-width.js';
import {type ScrollAlignment, type ScrollAnchor, TableVirtualizer, type VirtualRange} from './table-virtualizer.js';
import {
  MNDW_COLUMN_MENU_CHECK_EVENT,
  MNDW_COLUMN_MENU_TAG,
  type MndwColumnMenuCheckDetail,
  type MndwColumnMenuOption,
  type MndwPanelDismissDetail,
} from './column-menu.js';
import {
  ColumnVisibilityState,
  effectiveSort,
  nextSortState,
  resolveCellValue,
  resolveRowKey,
  selectAllState,
  sortRows,
  toggleKey,
  toggleSelectAll,
  validateColumns,
  validateRows,
} from './table-state.js';
import {
  type CellRenderer,
  type Column,
  DETAIL_COL_ID,
  MNDW_COLUMN_VISIBILITY_CHANGE_EVENT,
  MNDW_ERROR_EVENT,
  MNDW_ROW_ACTIVATE_EVENT,
  MNDW_ROW_EXPAND_EVENT,
  MNDW_ROW_REORDER_EVENT,
  MNDW_SELECTION_CHANGE_EVENT,
  MNDW_SORT_CHANGE_EVENT,
  type MndwColumnVisibilityChangeDetail,
  type MndwErrorDetail,
  type MndwRowActivateDetail,
  type MndwRowExpandDetail,
  type MndwRowReorderDetail,
  type MndwSelectionChangeDetail,
  type MndwSortChangeDetail,
  type MndwTableLabels,
  type PinDescriptor,
  type PinState,
  type RowKey,
  type ScrollToRowOptions,
  type SortState,
  type Violation,
} from './table-types.js';
import {createTableReorderOptions} from './table-reorder.js';

export const MNDW_TABLE_TAG = 'mndw-table';

const EVENT_OPTIONS = {bubbles: true, composed: true, cancelable: false};
const ROW_ACTIVATION_TRAVEL_PX = 4;
const stopEvent = (event: Event): void => event.stopPropagation();

function isRowControl(path: readonly EventTarget[]): boolean {
  return path.some((node) =>
    node instanceof HTMLElement && (
      node.tagName === 'BUTTON'
      || node.tagName === 'A'
      || node.tagName === 'INPUT'
      || node.tagName === 'SELECT'
      || node.tagName === 'TEXTAREA'
      || node.tagName === 'LABEL'
      || node.tagName === 'MNDW-CHECKBOX'
      || node.tagName === 'MNDW-SWITCH'
      || node.getAttribute('role') === 'button'
      || node.getAttribute('part') === 'drag-handle'
      || node.hasAttribute('data-no-expand')
      || node.hasAttribute('data-no-activate')
    )
  );
}

function pointerDistance(
  from: {clientX: number; clientY: number},
  to: {clientX: number; clientY: number},
): number {
  return Math.hypot(to.clientX - from.clientX, to.clientY - from.clientY);
}

function hasTextSelection(document: Document): boolean {
  const selection = document.getSelection();

  return selection !== null && !selection.isCollapsed;
}

function formatTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => String(values[key] ?? ''));
}

function classAttr(list: string[]): string | typeof nothing {
  return list.length > 0 ? list.join(' ') : nothing;
}

function defaultLabels(): MndwTableLabels {
  return {
    selectRow: (rowName) => formatTemplate(getMndwUiText('table.selectRow'), {rowName}),
    selectAll: getMndwUiText('table.selectAll'),
    sortBy: (columnLabel) => formatTemplate(getMndwUiText('table.sortBy'), {column: columnLabel}),
    columnMenu: getMndwUiText('table.columnMenu'),
    rowFallback: (index1Based) => formatTemplate(getMndwUiText('table.rowFallback'), {index: index1Based}),
    reorderRow: (rowName) => formatTemplate(getMndwUiText('table.reorderRow'), {rowName}),
    moveRowUp: (rowName) => formatTemplate(getMndwUiText('table.moveRowUp'), {rowName}),
    moveRowDown: (rowName) => formatTemplate(getMndwUiText('table.moveRowDown'), {rowName}),
    reordered: (rowName, pos, total) => formatTemplate(getMndwUiText('reorder.moved'), {label: rowName, pos, total}),
    invalidData: getMndwUiText('table.invalidData'),
    expandRow: (rowName) => formatTemplate(getMndwUiText('table.expandRow'), {rowName}),
    collapseRow: (rowName) => formatTemplate(getMndwUiText('table.collapseRow'), {rowName}),
  };
}

export class MndwTable<Row = unknown> extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    columns: {type: Array, attribute: false},
    rows: {type: Array, attribute: false},
    rowKey: {type: String, attribute: 'row-key'},
    virtual: {type: Boolean, reflect: true},
    estimatedRowHeight: {type: Number, attribute: 'estimated-row-height', reflect: true},
    overscan: {type: Number, attribute: 'overscan', reflect: true},
    selectable: {type: Boolean, reflect: true},
    selected: {type: Array, attribute: false},
    reorderable: {type: Boolean, reflect: true},
    reorderButtons: {type: Boolean, attribute: 'reorder-buttons', reflect: true},
    expandable: {type: Boolean, attribute: false},
    expandOn: {type: String, attribute: 'expand-on'},
    activateOn: {type: String, attribute: 'activate-on', reflect: true},
    toggleCell: {type: String, attribute: 'toggle-cell'},
    toggleAfterColumn: {type: String, attribute: 'toggle-after-column'},
    expanded: {type: Array, attribute: false},
    expandedRenderer: {type: Object, attribute: false},
    sort: {type: Object, attribute: false},
    sortMode: {type: String, attribute: 'sort-mode'},
    hiddenColumns: {type: Array, attribute: false},
    columnMenu: {type: Boolean, attribute: false},
    columnMenuOpen: {state: true},
    columnMenuPanelClass: {type: String, attribute: 'column-menu-panel-class'},
    caption: {type: String},
    label: {type: String},
    rowLabel: {type: Object, attribute: false},
    labels: {type: Object, attribute: false},
    emptyLabel: {type: String, attribute: 'empty-label'},
    layout: {type: String, reflect: true},
    minWidth: {type: String, attribute: 'min-width'},
    stickyHeader: {type: Boolean, attribute: 'sticky-header', reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}
      display: block;
      color: var(--mndw-text);
    }

    [part='toolbar'] {
      box-sizing: border-box;
      display: flex;
      align-items: center;
      gap: var(--mndw-space-2);
      min-height: var(--mndw-target-min);
      padding-block: var(--mndw-space-1);
      padding-inline: var(--mndw-space-2);
    }

    [part='column-menu-trigger'] {
      margin-inline-start: auto;
    }

    [part='viewport'] {
      box-sizing: border-box;
      overflow: auto;
      min-height: 0;
      overflow-anchor: none;
      scroll-behavior: auto !important;
      /* The shared bar overlays the content: keep its width free of cells, as the native gutter did. */
      padding-inline-end: var(--mndw-scrollbar-gutter, 0px);
    }

    [part='table'] {
      /* The sticky cells' z-index stays inside the table, below the shared bar. */
      isolation: isolate;
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
    }

    :host([layout='auto']) [part='table'] {
      table-layout: auto;
      width: max-content;
    }

    :host([virtual][layout='auto']) [part='table'] {
      table-layout: fixed;
      width: 100%;
    }

    [part='caption'] {
      font: var(--mndw-type-heading-3);
      text-align: start;
    }

    [part~='header-cell'] {
      text-align: start;
      padding: var(--mndw-space-2);
      padding-block: max(var(--mndw-space-2), calc((var(--mndw-target-min) - 1.25rem) / 2));
      border-bottom: 1px solid var(--mndw-border);
      color: var(--mndw-text-muted);
      font-weight: var(--mndw-weight-semibold);
    }

    [part~='header-cell'].sortable-header {
      padding: 0;
    }

    [part~='header-cell'][part~='select-cell'] {
      padding-block: max(0px, calc(var(--mndw-space-2) - var(--mndw-target-min)));
      /*
       * The check box stands on the baseline of a text line, and the line leaves room for descenders below it, which
       * lifts the box above the middle of the heading beside it. With no line height the line is as high as the box.
       */
      line-height: 0;
    }

    .sortable-header > .sort-button {
      box-sizing: border-box;
      width: 100%;
      min-height: var(--mndw-target-min);
      padding: var(--mndw-space-2);
    }

    /*
     * The button spans the cell, so the label and arrow follow the column's alignment like the values do. A cell
     * too narrow for both lets the arrow spill out at the start, so the label itself stays where the values are.
     */
    .align-end > .sort-button {
      justify-content: flex-end;
    }

    .align-center > .sort-button {
      justify-content: center;
    }

    /* The arrow goes before the label, so the label's own end is the column's end, in line with the values. */
    .align-end > .sort-button > [part='sort-indicator'] {
      order: -1;
      margin-inline: 0 var(--mndw-space-1);
    }

    /* An empty box as wide as the arrow keeps the label itself, not label and arrow, over the middle of the values. */
    .align-center > .sort-button::before {
      content: '';
      flex: 0 0 calc(1rem + var(--mndw-space-1));
    }

    [part='row'][data-row-controls='true'] {
      height: var(--mndw-target-min);
    }

    [part~='cell'] {
      padding: var(--mndw-space-2);
      border-bottom: 1px solid var(--mndw-border);
    }

    /*
     * The closing line under the last row. A host that draws its own border around the viewport sets
     * --mndw-table-last-row-border to 0, or the two lines sit side by side and read as one thick, misaligned line.
     */
    tbody [part='row']:last-child [part~='cell'] {
      border-bottom: var(--mndw-table-last-row-border, 1px solid var(--mndw-border));
    }

    [part~='select-cell'] {
      width: 2.5rem;
      padding-inline: var(--mndw-space-1);
      text-align: center;
    }

    [part~='expand-cell'] {
      width: 2.5rem;
      padding-inline: var(--mndw-space-1);
      text-align: center;
    }

    [part='expand-toggle'] {
      border: 0;
      background: none;
      color: inherit;
      font: inherit;
      cursor: pointer;
      padding: var(--mndw-space-1);
      /* type-exception: icon */
      font-size: 1rem;
      line-height: 1;
    }

    ${touchTarget('[part=\'column-menu-trigger\']', 'after')}
    ${touchTarget('[part=\'expand-toggle\']', 'after')}

    [part='expand-toggle']:focus-visible {
      ${focusRing}
    }

    [part='detail-cell'] {
      padding: 0;
      border-bottom: 1px solid var(--mndw-border);
    }

    [part='detail-row'] [part='detail-cell'] {
      background: var(--mndw-surface-raised);
    }

    [part='row']:hover [part~='cell'] {
      ${surfaceHover}
    }

    :host([activate-on='row']) [part='row'] {
      cursor: pointer;
    }

    .nowrap {
      white-space: nowrap;
    }

    .pinned {
      position: sticky;
      z-index: 1;
      background: var(--mndw-surface);
    }

    [part~='header-cell'].pinned {
      z-index: 2;
    }

    .pinned-last {
      border-inline-end: 1px solid var(--mndw-border);
    }

    :host([sticky-header]) [part~='header-cell'] {
      position: sticky;
      top: 0;
      z-index: 2;
      background: var(--mndw-surface);
    }

    :host([sticky-header]) [part~='header-cell'].pinned {
      z-index: 3;
    }

    [part='sort-indicator'] {
      display: inline-flex;
      width: 1rem;
      flex: 0 0 1rem;
      align-items: center;
      justify-content: center;
      margin-inline-start: var(--mndw-space-1);
      color: var(--mndw-text-subtle);
    }

    [part='sort-indicator'][data-sorted] {
      color: var(--mndw-text);
    }

    [part='reorder-controls'] {
      display: flex;
      align-items: center;
      justify-content: center;
    }

    [part='drag-handle'],
    [part='reorder-move'] {
      display: inline-flex;
      box-sizing: border-box;
      width: 2.5rem;
      min-height: 2.5rem;
      align-items: center;
      justify-content: center;
      border: 0;
      padding: var(--mndw-space-1);
      background: none;
      color: inherit;
      font: inherit;
    }

    [part='reorder-move'] {
      cursor: pointer;
    }

    [part='error'] {
      padding: var(--mndw-space-2);
      color: var(--mndw-danger);
      background: var(--mndw-danger-bg);
      border-radius: var(--mndw-radius-sm);
      margin-bottom: var(--mndw-space-2);
    }

    [part='empty'] {
      padding: var(--mndw-space-3);
      color: var(--mndw-text-muted);
      text-align: center;
    }

    [part='badge'] {
      display: inline-flex;
      align-items: baseline;
      color: var(--mndw-text);
      font: var(--mndw-type-caption);
    }

    [part='badge-dot'] {
      display: inline-block;
      flex: none;
      box-sizing: border-box;
      width: var(--mndw-space-2);
      height: var(--mndw-space-2);
      margin-inline-end: var(--mndw-space-2);
      border-radius: 50%;
      background: var(--mndw-text-subtle);
      background: ${neutralDotColor};
    }

    [part='badge-dot'][tone='danger'] {
      background: var(--mndw-danger);
    }

    [part='badge-dot'][tone='success'] {
      background: var(--mndw-success);
    }

    [part='badge-dot'][tone='warning'] {
      background: var(--mndw-warning);
    }

    [part='badge-dot'][tone='info'] {
      background: var(--mndw-info);
    }

    @media (forced-colors: active) {
      [part='badge-dot'],
      [part='badge-dot'][tone] {
        border: 1px solid CanvasText;
        background: Canvas;
        forced-color-adjust: none;
      }
    }

    .align-end {
      text-align: end;
    }

    .align-center {
      text-align: center;
    }

    .cell-kind-number {
      font-variant-numeric: tabular-nums;
    }

    .sort-button {
      border: 0;
      background: none;
      color: inherit;
      font: inherit;
      cursor: pointer;
      padding: 0;
      display: inline-flex;
      align-items: center;
    }

    .sort-button:focus-visible,
    [part='drag-handle']:focus-visible,
    [part='reorder-move']:focus-visible,
    [part='column-menu-trigger']:focus-visible {
      ${focusRing}
    }
  `;

  declare public columns: Column<Row>[];
  declare public rows: Row[];
  declare public rowKey: RowKey<Row>;
  declare public virtual: boolean;
  declare public estimatedRowHeight: number;
  declare public overscan: number;
  declare public selectable: boolean;
  declare public selected: string[];
  declare public reorderable: boolean;
  declare public reorderButtons: boolean;
  declare public expandable: boolean;
  declare public expandOn: 'toggle' | 'row';
  declare public activateOn: 'none' | 'row';
  declare public toggleCell: 'leading' | 'trailing';
  declare public toggleAfterColumn: string | undefined;
  declare public expanded: string[];
  declare public expandedRenderer: (() => CellRenderer<Row, Row>) | undefined;
  declare public sort: SortState | null;
  declare public sortMode: 'client' | 'manual';
  declare public hiddenColumns: string[] | undefined;
  declare public columnMenu: boolean;
  declare private columnMenuOpen: boolean;
  declare public columnMenuPanelClass: string;
  declare public caption: string;
  declare public label: string;
  declare public rowLabel: ((row: Row) => string) | undefined;
  declare public labels: Partial<MndwTableLabels> | undefined;
  declare public emptyLabel: string;
  declare public layout: 'fixed' | 'auto';
  declare public minWidth: string;
  declare public stickyHeader: boolean;

  private readonly visibilityState = new ColumnVisibilityState();
  private readonly geometryProvider: TableGeometryProvider;
  private virtualizer: TableVirtualizer | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private readonly observedElements = new Set<Element>();
  private observedViewport: HTMLElement | null = null;
  private pendingGeometryFrame: number | null = null;
  private observerAttempted = false;
  private warnedInactiveReason: string | null = null;
  private warnedStickyReason: string | null = null;
  private readonly warnedPinnedOverflows = new Set<string>();
  private pinnedResizeObserver: ResizeObserver | null = null;
  private pinnedObservedViewport: HTMLElement | null = null;
  private pinState: PinState = {byKey: new Map(), inactiveReason: null, inactiveColumnId: null};
  private lastViewportContentWidth: number | undefined;
  private pendingScrollTarget: {key: string; align: 'start' | 'center' | 'end' | 'nearest'} | null = null;
  private expectedProgrammaticScrollTop: number | undefined;
  private cellRegistry: CellRegistry<Row> | null = null;
  private readonly localeController = new LocaleController(this);
  private readonly scrollbarController = new ScrollbarController(this, () => this.viewportElement());
  private menuLayer: UiLayer | null = null;
  private cancelMenuFocusRetry: (() => void) | null = null;
  private menuTrigger: HTMLElement | null = null;
  private parkedViewport: HTMLElement | null = null;
  private parkedViewportBlur: (() => void) | null = null;
  // Delayed close callbacks from prior menus must not steal focus after reopening.
  private menuOpenGeneration = 0;
  private readonly menuApiCloseHadFocus = new WeakMap<UiLayer, boolean>();
  private reorderAttachment: AttachedReorder | null = null;
  private reorderRoot: HTMLElement | null = null;
  private pointerPress: {clientX: number; clientY: number} | null = null;
  private pointerTravel: number | null = null;

  private effectiveColumns: Column<Row>[] = [];
  private displayRows: Row[] = [];
  private effectiveHidden = new Set<string>();
  private internalVisibilityNeedsReconcile = false;
  private effectiveSortState: SortState | null = null;
  private selectedKeySet = new Set<string>();
  private lastCellReconcileSignature: string | null = null;
  private lastExpandedKeys = new Set<string>();
  private windowRows: Row[] = [];
  private virtualRange: VirtualRange | null = null;
  private violations: Violation[] = [];
  private lastViolationSignature = '';

  private static readonly WIDTH_EPSILON = 1;
  private static readonly UTILITY_COL_WIDTH = '2.5rem';
  private static readonly PIN_KEYS = {
    expandLead: '__mndw_pin_expandLead',
    select: '__mndw_pin_select',
    drag: '__mndw_pin_drag',
  } as const;

  constructor(geometryProvider?: TableGeometryProvider) {
    super();

    this.geometryProvider = geometryProvider ?? createDomTableGeometryProvider();
    this.columns = [];
    this.rows = [];
    this.rowKey = 'id' as RowKey<Row>;
    this.virtual = false;
    this.estimatedRowHeight = 49;
    this.overscan = 400;
    this.selectable = false;
    this.selected = [];
    this.reorderable = false;
    this.reorderButtons = false;
    this.expandable = false;
    this.expandOn = 'toggle';
    this.activateOn = 'none';
    this.toggleCell = 'leading';
    this.toggleAfterColumn = undefined;
    this.expanded = [];
    this.expandedRenderer = undefined;
    this.sort = null;
    this.sortMode = 'client';
    this.hiddenColumns = undefined;
    this.columnMenu = true;
    this.columnMenuOpen = false;
    this.columnMenuPanelClass = '';
    this.caption = '';
    this.label = '';
    this.rowLabel = undefined;
    this.labels = undefined;
    this.emptyLabel = '';
    this.layout = 'fixed';
    this.minWidth = '';
    this.stickyHeader = false;

    this.addEventListener('click', this.handleClick);
    this.addEventListener('keydown', this.handleKeyDown);
    this.addEventListener('pointerdown', this.handlePointerDown);
    this.addEventListener('pointerup', this.handlePointerUp);
    this.addEventListener('pointercancel', this.handlePointerCancel);
  }

  public override connectedCallback(): void {
    super.connectedCallback();

    this.observerAttempted = false;
    this.cellRegistry = new CellRegistry<Row>(this);
    this.lastCellReconcileSignature = null;

    this.requestUpdate();
  }

  public override disconnectedCallback(): void {
    this.detachReorder();
    this.clearParkedViewportFocus();
    this.teardownGeometry();
    this.stopPinnedWidthWatch();
    this.closeColumnMenu();
    this.cellRegistry?.drain();

    this.cellRegistry = null;

    super.disconnectedCallback();
  }

  public override willUpdate(changedProperties: Map<string | number | symbol, unknown>): void {
    if (
      !this.hasUpdated
      || changedProperties.size > 0
      || this.internalVisibilityNeedsReconcile
      || this.lastCellReconcileSignature === null
    ) {
      this.internalVisibilityNeedsReconcile = false;

      this.reconcileState(true);
    } else {
      this.updateVirtualWindow();
    }

    this.unobserveStaleGeometryTargets();
  }

  private reconcileState(forceCellReconcile: boolean): void {
    const previousSortState = this.effectiveSortState;
    const previousStructureSignature = this.logicalStructureSignature(this.displayRows, this.lastExpandedKeys);
    const anchorBeforeLogicalChange = this.captureCurrentAnchor();

    this.configureGeometryMode();
    this.configureLayoutMode();

    const columnViolations = validateColumns(this.columns);
    const {rows: validRows, violations: rowViolations} = validateRows(this.rows, this.rowKey);

    this.violations = [...columnViolations, ...rowViolations];

    this.emitErrorIfChanged();

    this.effectiveColumns = this.columns
      .filter((column, index, all) => all.findIndex((candidate) => candidate.id === column.id) === index)
      .filter((column) => !column.id.startsWith('__mndw_'));

    this.effectiveHidden = this.visibilityState.effectiveHidden(this.effectiveColumns, this.hiddenColumns);
    this.effectiveSortState = effectiveSort(this.effectiveColumns, this.sort, this.effectiveHidden);
    this.pinState = this.computePinState();

    this.applyStickyInactive(this.pinState);

    const sortChanged = !this.sameSortState(previousSortState, this.effectiveSortState);

    const visibleColumnIds = new Set(
      this.effectiveColumns.filter((column) => !this.effectiveHidden.has(column.id)).map((column) => column.id),
    );

    if (this.sortMode === 'client' && this.effectiveSortState !== null) {
      this.displayRows = sortRows(validRows, this.effectiveColumns, this.effectiveSortState, this.locale());
    } else {
      this.displayRows = validRows;
    }

    const expandedKeys = this.expandedSet();

    this.selectedKeySet = new Set(this.selected);

    const structureChanged =
      previousStructureSignature !== this.logicalStructureSignature(this.displayRows, expandedKeys);

    if (this.isVirtualRenderingActive()) {
      const virtualizer = this.getVirtualizer();
      const keys = this.displayRows.map((row) => resolveRowKey(this.rowKey, row));

      for (const key of this.lastExpandedKeys) {
        if (!expandedKeys.has(key)) {
          virtualizer.clearDetailMeasurement(key);
        }
      }

      virtualizer.configure({
        estimatedRowHeight: this.normalizedEstimatedRowHeight(),
        detailEstimate: 160,
      });
      virtualizer.setRows(keys, expandedKeys);

      this.updateVirtualWindow(false);

      if (sortChanged) {
        const viewport = this.viewportElement();
        const header = this.headerElement();

        if (viewport !== null && header !== null) {
          this.pendingScrollTarget = null;

          this.writeBodyScrollOffset(viewport, header, 0);
          this.updateVirtualWindow(false);
        }
      } else if (structureChanged && anchorBeforeLogicalChange !== undefined) {
        const viewport = this.viewportElement();
        const header = this.headerElement();

        if (viewport !== null && header !== null) {
          const currentRange = virtualizer.range(
            this.bodyScrollOffset(viewport, header),
            this.geometryProvider.getViewportClientHeight(viewport),
            this.normalizedOverscan(),
          );
          const maxBodyOffset = Math.max(
            0,
            currentRange.totalHeight - this.geometryProvider.getViewportClientHeight(viewport),
          );
          const restoredOffset = virtualizer.restoreAnchor(anchorBeforeLogicalChange, maxBodyOffset);

          this.writeBodyScrollOffset(viewport, header, restoredOffset);
          this.updateVirtualWindow(false);
        }
      }

      this.lastExpandedKeys = new Set(expandedKeys);
    } else {
      this.virtualRange = null;
      this.windowRows = this.displayRows;
    }

    if (
      this.pendingScrollTarget !== null
      && !this.displayRows.some((row) => resolveRowKey(this.rowKey, row) === this.pendingScrollTarget?.key)
    ) {
      this.pendingScrollTarget = null;
    }

    this.reconcileVisibleCells(forceCellReconcile, visibleColumnIds);
  }

  protected override updated(_changedProperties: Map<string | number | symbol, unknown>): void {
    this.menuLayer?.reposition();
    this.syncPinnedWidthWatch();
    this.syncReorderAttachment();

    if (!this.isVirtualRenderingActive()) {
      this.teardownGeometry();

      return;
    }

    this.syncGeometryTargets();
    this.scheduleGeometryFrame();
  }

  private syncReorderAttachment(): void {
    const root = this.shadowRoot?.querySelector<HTMLElement>('tbody') ?? null;
    const viewport = this.viewportElement();

    if (!this.canReorderRows || root === null || viewport === null) {
      this.detachReorder();

      return;
    }

    if (this.reorderRoot !== root) {
      this.detachReorder();

      this.reorderRoot = root;
      this.reorderAttachment = attachReorder(root, this.tableReorderOptions(viewport));

      return;
    }

    this.reorderAttachment?.update(this.tableReorderOptions(viewport));
  }

  private detachReorder(): void {
    this.reorderAttachment?.detach();

    this.reorderAttachment = null;
    this.reorderRoot = null;
  }

  private tableReorderOptions(viewport: HTMLElement): ReturnType<typeof createTableReorderOptions> {
    return createTableReorderOptions({
      table: this,
      list: () => this.reorderRoot,
      viewport: () => viewport,
      header: () => this.headerElement(),
      stickyHeader: () => this.stickyHeader,
      labels: () => this.resolveLabels(),
      onMove: (move) => {
        this.dispatchEvent(
          new CustomEvent<MndwRowReorderDetail>(
            MNDW_ROW_REORDER_EVENT,
            {
              ...EVENT_OPTIONS,
              detail: {key: move.id, beforeKey: move.beforeId},
            },
          ),
        );

        return this.updateComplete;
      },
    });
  }

  protected override render(): unknown {
    const labels = this.resolveLabels();
    const showEmpty = this.displayRows.length === 0 && this.emptyLabel;
    const showToolbar = this.columnMenu && !showEmpty;

    return html`
      ${this.violations.length > 0 ? html`<div part="error" role="alert">${labels.invalidData}</div>` : nothing}
      ${showToolbar ? this.renderToolbar(labels) : nothing}
      ${
      showEmpty
        ? html`<div part="empty">${this.emptyLabel}</div>`
        : html`
          <div class="mndw-table-viewport" part="viewport">
            <table
              part="table"
              style=${this.tableStyle()}
              aria-label=${this.caption ? nothing : this.label || nothing}
              aria-rowcount=${this.virtual ? this.logicalRowCount() : nothing}
            >
              ${this.caption ? html`<caption part="caption">${this.caption}</caption>` : nothing}
              ${this.renderHeader(labels)}
              <tbody>
                ${this.virtualRange === null ? nothing : this.renderSpacer(this.virtualRange.paddingBefore)}
                ${
          repeat(
            this.windowRows,
            (row) => resolveRowKey(this.rowKey, row),
            (row, index) => this.renderRow(row, index, labels),
          )
        }
                ${this.virtualRange === null ? nothing : this.renderSpacer(this.virtualRange.paddingAfter)}
              </tbody>
            </table>
          </div>`
    }
    `;
  }

  private renderToolbar(labels: MndwTableLabels): unknown {
    return html`
      <div part="toolbar">
        <button
          part="column-menu-trigger"
          class="sort-button"
          type="button"
          aria-label=${labels.columnMenu}
          aria-haspopup="menu"
          aria-expanded=${String(this.columnMenuOpen)}
        ><mndw-icon name="settings"></mndw-icon></button>
      </div>
    `;
  }

  private renderSpacer(height: number): unknown {
    if (!Number.isFinite(height) || height <= 0) {
      return nothing;
    }

    return html`<tr part="virtual-spacer" aria-hidden="true">
      <td colspan=${this.columnSpan()} style="height: ${height}px; padding: 0; border: 0;"></td>
    </tr>`;
  }

  private renderHeader(labels: MndwTableLabels): unknown {
    return html`
      <thead part="header">
        <tr part="header-row" aria-rowindex=${this.virtual ? 1 : nothing}>
          ${this.shouldRenderLeadingToggle() ? this.renderExpandHeaderCell(MndwTable.PIN_KEYS.expandLead) : nothing}
          ${
      this.selectable
        ? html`<th
            part="header-cell select-cell"
            scope="col"
            class=${classAttr(this.pinClasses(MndwTable.PIN_KEYS.select))}
            style=${this.utilityPinStyle(MndwTable.PIN_KEYS.select)}
          >
              ${
          this.renderCheckbox({
            ariaLabel: labels.selectAll,
            checked: this.isAllSelected(),
            indeterminate: this.isIndeterminate(),
            selectAll: true,
          })
        }
            </th>`
        : nothing
    }
          ${
      this.canReorderRows
        ? html`<th
            part="header-cell"
            scope="col"
            class=${classAttr(this.pinClasses(MndwTable.PIN_KEYS.drag))}
            style=${this.utilityPinStyle(MndwTable.PIN_KEYS.drag)}
          ></th>`
        : nothing
    }
          ${
      this.effectiveColumns
        .filter((column) => !this.effectiveHidden.has(column.id))
        .map((column) =>
          html`
          ${this.renderHeaderCell(column, labels)}
          ${this.shouldRenderToggleAfter(column.id) ? this.renderExpandHeaderCell() : nothing}
        `
        )
    }
          ${this.shouldRenderTrailingToggle() ? this.renderExpandHeaderCell() : nothing}
        </tr>
      </thead>
    `;
  }

  private renderExpandHeaderCell(pinKey?: string): unknown {
    return html`<th
      part="header-cell expand-cell"
      scope="col"
      class=${classAttr(pinKey === undefined ? [] : this.pinClasses(pinKey))}
      style=${pinKey === undefined ? nothing : this.utilityPinStyle(pinKey)}
    ></th>`;
  }

  private renderHeaderCell(column: Column<Row>, labels: MndwTableLabels): unknown {
    const align = classAttr([
      ...this.alignClassList(column),
      ...this.pinClasses(column.id),
      ...(column.sortable === true ? ['sortable-header'] : []),
    ]);
    const style = this.columnStyle(column);

    if (column.sortable !== true) {
      return html`<th part="header-cell" scope="col" class=${align} style=${style}>${column.label}</th>`;
    }

    const direction = this.effectiveSortState?.columnId === column.id ? this.effectiveSortState?.direction : undefined;
    const ariaSort = direction === 'asc' ? 'ascending' : direction === 'desc' ? 'descending' : nothing;
    const indicatorName = direction === 'asc'
      ? 'arrow-up'
      : direction === 'desc'
      ? 'arrow-down'
      : 'arrow-up-down';

    return html`
      <th part="header-cell" scope="col" class=${align} style=${style} aria-sort=${ariaSort}>
        <button
          class="sort-button"
          type="button"
          data-sort-column=${column.id}
          aria-label=${labels.sortBy(column.label)}
        >${column.label}<span part="sort-indicator" ?data-sorted=${direction !== undefined}>
          <mndw-icon name=${indicatorName}></mndw-icon>
        </span></button>
      </th>
    `;
  }

  private renderRow(row: Row, index: number, labels: MndwTableLabels): unknown {
    const key = resolveRowKey(this.rowKey, row);
    const isExpanded = this.expandedSet().has(key);
    const detailSlot = this.cellRegistry?.getSlotId(key, DETAIL_COL_ID);
    const rowControls = this.hasRowControls() ? 'true' : nothing;

    return html`
      <tr part="row" data-row-key=${key} data-row-controls=${rowControls}
        data-mndw-reorder-id=${this.canReorderRows ? key : nothing}
        data-mndw-reorder-label=${this.canReorderRows ? this.rowName(row, index) : nothing}
        aria-rowindex=${this.virtual ? this.logicalRowIndex(key, false) : nothing}>
        ${
      this.shouldRenderLeadingToggle()
        ? this.renderExpandCell(row, index, key, labels, MndwTable.PIN_KEYS.expandLead)
        : nothing
    }
        ${
      this.selectable
        ? html`<td
            part="select-cell cell"
            class=${classAttr(this.pinClasses(MndwTable.PIN_KEYS.select))}
            style=${this.utilityPinStyle(MndwTable.PIN_KEYS.select)}
          >
            ${
          this.renderCheckbox({
            ariaLabel: labels.selectRow(this.rowName(row, index)),
            checked: this.selectedKeySet.has(key),
            indeterminate: false,
            rowKey: key,
          })
        }
          </td>`
        : nothing
    }
        ${
      this.canReorderRows
        ? this.renderReorderCell(row, index, key, labels)
        : nothing
    }
        ${
      this.effectiveColumns
        .filter((column) => !this.effectiveHidden.has(column.id))
        .map((column) =>
          html`
          ${this.renderCell(column, row)}
          ${this.shouldRenderToggleAfter(column.id) ? this.renderExpandCell(row, index, key, labels) : nothing}
        `
        )
    }
        ${this.shouldRenderTrailingToggle() ? this.renderExpandCell(row, index, key, labels) : nothing}
      </tr>
      ${
      this.expandable && isExpanded
        ? html`<tr
          part="detail-row"
          data-row-key=${key}
          data-mndw-reorder-with=${this.canReorderRows ? key : nothing}
          aria-rowindex=${this.virtual ? this.logicalRowIndex(key, true) : nothing}
        ><td part="detail-cell" colspan=${this.columnSpan()}>${
          detailSlot !== undefined
            ? html`<slot name=${detailSlot}></slot>`
            : nothing
        }</td></tr>`
        : nothing
    }
    `;
  }

  private renderReorderCell(row: Row, index: number, key: string, labels: MndwTableLabels): unknown {
    const name = this.rowName(row, index);

    return html`
      <td
        part="cell"
        class=${classAttr(this.pinClasses(MndwTable.PIN_KEYS.drag))}
        style=${this.utilityPinStyle(MndwTable.PIN_KEYS.drag)}
      >
        <div part="reorder-controls">
          <button
            part="drag-handle"
            type="button"
            data-row-key=${key}
            data-mndw-reorder-handle
            aria-label=${labels.reorderRow(name)}
          ><mndw-icon name="menu"></mndw-icon></button>
          ${
      this.reorderButtons
        ? html`
              <button
                part="reorder-move"
                type="button"
                data-mndw-reorder-move="up"
                aria-label=${labels.moveRowUp(name)}
                ?disabled=${index === 0}
              ><mndw-icon name="arrow-up"></mndw-icon></button>
              <button
                part="reorder-move"
                type="button"
                data-mndw-reorder-move="down"
                aria-label=${labels.moveRowDown(name)}
                ?disabled=${index === this.displayRows.length - 1}
              ><mndw-icon name="arrow-down"></mndw-icon></button>
            `
        : nothing
    }
        </div>
      </td>
    `;
  }

  private renderExpandCell(row: Row, index: number, key: string, labels: MndwTableLabels, pinKey?: string): unknown {
    const isExpanded = this.expandedSet().has(key);
    const name = this.rowName(row, index);

    return html`<td
      part="cell expand-cell"
      class=${classAttr(pinKey === undefined ? [] : this.pinClasses(pinKey))}
      style=${pinKey === undefined ? nothing : this.utilityPinStyle(pinKey)}
    >
      <button
        part="expand-toggle"
        type="button"
        data-expand-key=${key}
        aria-expanded=${isExpanded ? 'true' : 'false'}
        aria-label=${isExpanded ? labels.collapseRow(name) : labels.expandRow(name)}
      ><mndw-icon name=${isExpanded ? 'chevron-down' : 'chevron-right'}></mndw-icon></button>
    </td>`;
  }

  private hasRowControls(): boolean {
    return this.selectable || this.expandable || this.canReorderRows;
  }

  private renderCell(column: Column<Row>, row: Row): unknown {
    const align = [...this.alignClassList(column), ...this.pinClasses(column.id)];
    const style = this.columnStyle(column);
    const slotId = column.renderer !== undefined
      ? this.cellRegistry?.getSlotId(resolveRowKey(this.rowKey, row), column.id)
      : undefined;

    // Custom-renderer cells: align classes only, NO cell-kind-number (matches the old build order).
    if (slotId !== undefined) {
      return html`<td part="cell" class=${classAttr(align)} style=${style}><slot name=${slotId}></slot></td>`;
    }

    const classes = column.kind === 'number' ? [...align, 'cell-kind-number'] : align;
    const value = resolveCellValue(column, row);

    return html`<td part="cell" class=${classAttr(classes)} style=${style}>${
      this.renderBuiltIn(column, value, row)
    }</td>`;
  }

  private renderBuiltIn(column: Column<Row>, value: unknown, row: Row): unknown {
    if (column.kind === 'badge') {
      const badge = column.badge?.(value as never, row);

      // undefined badge -> empty cell (the old empty Text node is intentionally dropped; both ''
      // and nothing render no node in a Lit child expression).
      if (badge === undefined) {
        return nothing;
      }

      return html`<span part="badge"
        ><span part="badge-dot" tone=${badge.tone}></span>${badge.text}</span>`;
    }

    if (column.kind === 'boolean') {
      return value
        ? html`<mndw-icon name="check"></mndw-icon>`
        : html`<mndw-icon name="minus"></mndw-icon>`;
    }

    return value === null || value === undefined ? '' : String(value as string | number);
  }

  private renderCheckbox(options: {
    ariaLabel: string;
    checked: boolean;
    indeterminate: boolean;
    rowKey?: string;
    selectAll?: boolean;
  }): unknown {
    return html`<mndw-checkbox
      @input=${stopEvent}
      @change=${this.handleCheckboxChange}
      aria-label=${options.ariaLabel}
      part=${options.selectAll ? 'select-all' : nothing}
      ?data-select-all=${options.selectAll ?? false}
      data-row-key=${options.rowKey ?? nothing}
      .checked=${options.checked}
      .indeterminate=${options.indeterminate}
    ></mndw-checkbox>`;
  }

  private expandedSet(): Set<string> {
    return new Set(this.expanded);
  }

  private getVirtualizer(): TableVirtualizer {
    if (this.virtualizer === null) {
      this.virtualizer = new TableVirtualizer({
        estimatedRowHeight: this.normalizedEstimatedRowHeight(),
        detailEstimate: 160,
      });
    }

    return this.virtualizer;
  }

  private captureCurrentAnchor(): ScrollAnchor | undefined {
    if (!this.isVirtualRenderingActive() || this.virtualizer === null) {
      return undefined;
    }

    const viewport = this.viewportElement();
    const header = this.headerElement();

    return viewport === null || header === null
      ? undefined
      : this.virtualizer.captureAnchor(this.bodyScrollOffset(viewport, header));
  }

  private logicalStructureSignature(rows: readonly Row[], expandedKeys: ReadonlySet<string>): string {
    return [
      rows.map((row) => resolveRowKey(this.rowKey, row)).join('\u0000'),
      [...expandedKeys].join('\u0000'),
    ].join('\u0001');
  }

  private configureGeometryMode(): void {
    if (!this.virtual) {
      this.setVirtualInactiveReason(null);
      this.teardownGeometry();

      return;
    }

    if (this.resizeObserver === null && !this.observerAttempted) {
      this.observerAttempted = true;
      this.resizeObserver = this.geometryProvider.createResizeObserver(this.handleGeometryResize);
    }

    if (this.resizeObserver === null) {
      this.setVirtualInactiveReason('resize-observer-unavailable');

      return;
    }

    if (this.reorderable) {
      this.teardownGeometry();
      this.setVirtualInactiveReason('reorderable');

      return;
    }

    this.setVirtualInactiveReason(null);
  }

  private configureLayoutMode(): void {
    const inactive = this.virtual && this.layout === 'auto';

    if (inactive) {
      this.setAttribute('data-mndw-layout-inactive', 'virtual');
    } else {
      this.removeAttribute('data-mndw-layout-inactive');
    }
  }

  private isVirtualRenderingActive(): boolean {
    return this.virtual && !this.reorderable && this.resizeObserver !== null;
  }

  private setVirtualInactiveReason(reason: string | null): void {
    if (reason === null) {
      this.removeAttribute('data-mndw-virtual-inactive');
    } else {
      this.setAttribute('data-mndw-virtual-inactive', reason);

      if (this.warnedInactiveReason !== reason) {
        this.warnedInactiveReason = reason;

        console.warn(`<${MNDW_TABLE_TAG}> virtualization inactive: ${reason}`);
      }
    }
  }

  private updateVirtualWindow(reconcileCells = true): void {
    if (!this.isVirtualRenderingActive() || this.virtualizer === null) {
      return;
    }

    const viewport = this.viewportElement();
    const header = this.headerElement();
    const scrollOffset = viewport === null || header === null ? 0 : this.bodyScrollOffset(viewport, header);
    const viewportHeight = viewport === null ? 0 : this.geometryProvider.getViewportClientHeight(viewport);

    this.virtualRange = this.virtualizer.range(scrollOffset, viewportHeight, this.normalizedOverscan());

    const nextRows = this.displayRows.slice(this.virtualRange.start, this.virtualRange.end);

    if (viewport !== null && this.windowRows !== nextRows) {
      const previousWindow = this.windowRows.map((row) => resolveRowKey(this.rowKey, row)).join('\u0000');
      const nextWindow = nextRows.map((row) => resolveRowKey(this.rowKey, row)).join('\u0000');

      if (previousWindow !== nextWindow) {
        this.evacuateFocusBeforeWindowRemoval(viewport, this.windowRows, nextRows);
      }
    }

    this.windowRows = nextRows;

    if (reconcileCells) {
      this.reconcileVisibleCells(false);
    }
  }

  private reconcileVisibleCells(force: boolean, visibleColumnIds?: ReadonlySet<string>): void {
    const visibleIds = visibleColumnIds ?? new Set(
      this.effectiveColumns.filter((column) => !this.effectiveHidden.has(column.id)).map((column) => column.id),
    );
    const signature = [
      this.windowRows.map((row) => resolveRowKey(this.rowKey, row)).join('\u0000'),
      [...visibleIds].join('\u0000'),
      [...this.expandedSet()].join('\u0000'),
    ].join('\u0001');

    if (!force && signature === this.lastCellReconcileSignature) {
      return;
    }

    this.cellRegistry?.reconcile(
      this.windowRows,
      (row) => resolveRowKey(this.rowKey, row),
      this.effectiveColumns,
      visibleIds,
      resolveCellValue,
      this.expandedSet(),
      this.expandedRenderer as (() => CellRenderer<Row>) | undefined,
    );

    this.lastCellReconcileSignature = signature;
  }

  private bodyScrollOffset(viewport: HTMLElement, header: HTMLElement): number {
    return Math.max(
      0,
      this.geometryProvider.getViewportScrollTop(viewport) - this.geometryProvider.measure(header).height,
    );
  }

  /** The height a header that stays at the top of the viewport takes from it; 0 when the header scrolls away. */
  private stickyHeaderInset(header: HTMLElement): number {
    const cell = header.querySelector<HTMLElement>('[part~="header-cell"]');

    return cell !== null && getComputedStyle(cell).position === 'sticky'
      ? this.geometryProvider.measure(header).height
      : 0;
  }

  /**
   * Where a row goes when the table scrolls to it. The body offset counts from the first row, and with a sticky header
   * the free part of the viewport starts `inset` px lower, so the row must not go under the header.
   */
  private rowScrollTarget(
    viewport: HTMLElement,
    header: HTMLElement,
    key: string,
    align: ScrollAlignment,
  ): {bodyOffset: number; inset: number} | undefined {
    if (this.virtualizer === null) {
      return undefined;
    }

    const inset = this.stickyHeaderInset(header);
    const bodyOffset = this.virtualizer.offsetForRow(
      key,
      align,
      this.geometryProvider.getViewportClientHeight(viewport) - inset,
      inset > 0 ? this.geometryProvider.getViewportScrollTop(viewport) : this.bodyScrollOffset(viewport, header),
    );

    return bodyOffset === undefined ? undefined : {bodyOffset, inset};
  }

  private writeBodyScrollOffset(viewport: HTMLElement, header: HTMLElement, bodyOffset: number, inset = 0): void {
    if (this.virtualizer === null) {
      return;
    }

    const headerHeight = this.geometryProvider.measure(header).height;
    const viewportHeight = this.geometryProvider.getViewportClientHeight(viewport);
    const currentScrollTop = this.geometryProvider.getViewportScrollTop(viewport);
    const totalHeight = this.virtualizer.range(
      this.bodyScrollOffset(viewport, header),
      viewportHeight,
      this.normalizedOverscan(),
    ).totalHeight;
    const maxScrollTop = Math.max(0, headerHeight + totalHeight - viewportHeight);
    const bodyStart = headerHeight - inset;
    const requestedScrollTop = bodyOffset <= 0 && currentScrollTop < bodyStart
      ? currentScrollTop
      : bodyStart + Math.max(0, bodyOffset);

    const nextScrollTop = Math.min(maxScrollTop, Math.max(0, requestedScrollTop));

    this.expectedProgrammaticScrollTop = nextScrollTop;

    this.geometryProvider.setViewportScrollTop(viewport, nextScrollTop);
  }

  private syncGeometryTargets(): void {
    const observer = this.resizeObserver;
    const viewport = this.viewportElement();
    const header = this.headerElement();

    if (observer === null || viewport === null || header === null) {
      return;
    }

    const targets = new Map<Element, TableMeasurementTarget>();

    targets.set(viewport, {kind: 'viewport'});
    targets.set(header, {kind: 'header'});

    for (const row of this.shadowRoot?.querySelectorAll<HTMLElement>('[part="row"]') ?? []) {
      const rowKey = row.getAttribute('data-row-key');

      if (rowKey !== null && rowKey !== '') {
        targets.set(row, {kind: 'summary', rowKey});
      }
    }

    for (const detail of this.shadowRoot?.querySelectorAll<HTMLElement>('[part="detail-row"]') ?? []) {
      const rowKey = detail.getAttribute('data-row-key');

      if (rowKey !== null && rowKey !== '') {
        targets.set(detail, {kind: 'detail', rowKey});
      }
    }

    for (const element of this.observedElements) {
      if (!targets.has(element)) {
        observer.unobserve(element);
        this.observedElements.delete(element);
      }
    }

    for (const [element, target] of targets) {
      registerTableMeasurementTarget(element, target);

      if (!this.observedElements.has(element)) {
        observer.observe(element);
        this.observedElements.add(element);
      }
    }

    if (this.observedViewport !== viewport) {
      this.observedViewport?.removeEventListener('scroll', this.handleViewportScroll);
      viewport.addEventListener('scroll', this.handleViewportScroll);

      this.observedViewport = viewport;
    }
  }

  private unobserveStaleGeometryTargets(): void {
    if (this.resizeObserver === null) {
      return;
    }

    const desiredKeys = new Set(this.windowRows.map((row) => resolveRowKey(this.rowKey, row)));
    const expandedKeys = this.expandedSet();

    for (const element of this.observedElements) {
      const target = lookupTableMeasurementTarget(element);

      if (
        target?.kind === 'summary' && !desiredKeys.has(target.rowKey)
        || target?.kind === 'detail' && (!desiredKeys.has(target.rowKey) || !expandedKeys.has(target.rowKey))
      ) {
        this.resizeObserver.unobserve(element);
        this.observedElements.delete(element);
      }
    }
  }

  private scheduleGeometryFrame(): void {
    if (!this.isVirtualRenderingActive() || this.pendingGeometryFrame !== null) {
      return;
    }

    this.pendingGeometryFrame = this.geometryProvider.requestAnimationFrame(this.handleGeometryFrame);
  }

  private readonly handleGeometryResize: ResizeObserverCallback = (): void => {
    this.scheduleGeometryFrame();
  };

  private readonly handleViewportScroll = (): void => {
    const viewport = this.observedViewport;

    if (viewport !== null && this.expectedProgrammaticScrollTop !== undefined) {
      const current = this.geometryProvider.getViewportScrollTop(viewport);

      if (Math.abs(current - this.expectedProgrammaticScrollTop) <= 0.25) {
        this.expectedProgrammaticScrollTop = undefined;

        this.scheduleGeometryFrame();

        return;
      }
    }

    this.pendingScrollTarget = null;

    this.scheduleGeometryFrame();
  };

  private readonly handleGeometryFrame: FrameRequestCallback = (): void => {
    this.pendingGeometryFrame = null;

    if (!this.isConnected || !this.isVirtualRenderingActive() || this.virtualizer === null) {
      return;
    }

    const viewport = this.viewportElement();
    const header = this.headerElement();

    if (viewport === null || header === null) {
      return;
    }

    this.geometryProvider.measure(viewport);

    const headerRect = this.geometryProvider.measure(header);
    const nextWidth = this.geometryProvider.getViewportContentWidth(viewport);
    const bodyOffsetBeforeMeasure = this.bodyScrollOffset(viewport, header);
    const anchor = this.virtualizer.captureAnchor(bodyOffsetBeforeMeasure);
    let geometryChanged = false;

    if (this.lastViewportContentWidth === undefined) {
      this.lastViewportContentWidth = nextWidth;
    } else if (
      Number.isFinite(nextWidth)
      && Math.abs(nextWidth - this.lastViewportContentWidth) >= MndwTable.WIDTH_EPSILON
    ) {
      this.lastViewportContentWidth = nextWidth;

      this.virtualizer.resetWidthEpoch();

      geometryChanged = true;
    }

    for (const element of this.observedElements) {
      const target = lookupTableMeasurementTarget(element);

      if (target?.kind === 'summary') {
        geometryChanged =
          this.virtualizer.recordSummaryMeasurement(target.rowKey, this.geometryProvider.measure(element).height)
          || geometryChanged;
      } else if (target?.kind === 'detail') {
        geometryChanged =
          this.virtualizer.recordDetailMeasurement(target.rowKey, this.geometryProvider.measure(element).height)
          || geometryChanged;
      }
    }

    const scrollOffset = Math.max(
      0,
      this.geometryProvider.getViewportScrollTop(viewport) - headerRect.height,
    );
    const nextRange = this.virtualizer.range(
      scrollOffset,
      this.geometryProvider.getViewportClientHeight(viewport),
      this.normalizedOverscan(),
    );
    const previousWindow = this.windowRows.map((row) => resolveRowKey(this.rowKey, row)).join('\u0000');
    const nextRows = this.displayRows.slice(nextRange.start, nextRange.end);
    const nextWindow = nextRows.map((row) => resolveRowKey(this.rowKey, row)).join('\u0000');

    if (previousWindow !== nextWindow) {
      this.evacuateFocusBeforeWindowRemoval(viewport, this.windowRows, nextRows);
    }

    this.virtualRange = nextRange;
    this.windowRows = nextRows;

    this.reconcileVisibleCells(false);

    let targetCorrected = false;

    if (this.pendingScrollTarget !== null) {
      const target = this.pendingScrollTarget;
      const targetElement = [...this.observedElements].find((element) => {
        const measurementTarget = lookupTableMeasurementTarget(element);

        return measurementTarget?.kind === 'summary' && measurementTarget.rowKey === target.key;
      });

      if (targetElement !== undefined) {
        const scrollTarget = this.rowScrollTarget(viewport, header, target.key, target.align);

        if (scrollTarget !== undefined) {
          this.writeBodyScrollOffset(viewport, header, scrollTarget.bodyOffset, scrollTarget.inset);
        }

        this.pendingScrollTarget = null;
        targetCorrected = true;
      }
    }

    if (geometryChanged && !targetCorrected && anchor !== undefined) {
      const maxBodyOffset = Math.max(
        0,
        nextRange.totalHeight - this.geometryProvider.getViewportClientHeight(viewport),
      );
      const restoredOffset = this.virtualizer.restoreAnchor(anchor, maxBodyOffset);

      this.writeBodyScrollOffset(viewport, header, restoredOffset);
    }

    if (geometryChanged || previousWindow !== nextWindow) {
      this.requestUpdate();
    }
  };

  private teardownGeometry(): void {
    this.observedViewport?.removeEventListener('scroll', this.handleViewportScroll);

    this.observedViewport = null;

    if (this.resizeObserver !== null) {
      for (const element of this.observedElements) {
        this.resizeObserver.unobserve(element);
      }

      this.resizeObserver.disconnect();

      this.resizeObserver = null;
    }

    this.observedElements.clear();

    this.observerAttempted = false;

    if (this.pendingGeometryFrame !== null) {
      this.geometryProvider.cancelAnimationFrame(this.pendingGeometryFrame);

      this.pendingGeometryFrame = null;
    }

    this.lastViewportContentWidth = undefined;
    this.expectedProgrammaticScrollTop = undefined;
  }

  private normalizedEstimatedRowHeight(): number {
    return Number.isFinite(this.estimatedRowHeight) && this.estimatedRowHeight > 0
      ? this.estimatedRowHeight
      : 49;
  }

  private normalizedOverscan(): number {
    return Number.isFinite(this.overscan) && this.overscan >= 0 ? this.overscan : 400;
  }

  private viewportElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]') ?? null;
  }

  private get canReorderRows(): boolean {
    return this.reorderable && this.effectiveSortState === null;
  }

  private headerElement(): HTMLElement | null {
    return this.shadowRoot?.querySelector<HTMLElement>('[part="header-row"]') ?? null;
  }

  private collectFocusChain(): FocusChainEntry[] {
    const chain: FocusChainEntry[] = [];
    let activeElement: Element | null = document.activeElement;

    while (activeElement !== null) {
      chain.push({rowKey: this.focusedRowKeyForElement(activeElement)});

      const nestedActive = activeElement.shadowRoot?.activeElement;

      if (!(nestedActive instanceof Element) || nestedActive === activeElement) {
        break;
      }

      activeElement = nestedActive;
    }

    return chain;
  }

  private focusedRowKeyForElement(element: Element): string | undefined {
    const parkedRowKey = this.cellRegistry?.getRowKeyForNode(element);

    if (parkedRowKey !== undefined) {
      return parkedRowKey;
    }

    return element.closest('[part="row"], [part="detail-row"]')?.getAttribute('data-row-key') ?? undefined;
  }

  private evacuateFocusBeforeWindowRemoval(
    viewport: HTMLElement,
    previousRows: readonly Row[],
    nextRows: readonly Row[],
  ): void {
    const previousKeys = new Set(previousRows.map((row) => resolveRowKey(this.rowKey, row)));
    const nextKeys = new Set(nextRows.map((row) => resolveRowKey(this.rowKey, row)));
    const focusedKey = resolveFocusedRowKey(this.collectFocusChain());

    if (focusedKey !== undefined && previousKeys.has(focusedKey) && !nextKeys.has(focusedKey)) {
      // In Chromium, a permanent tabindex="-1" on the viewport makes forward Tab skip every control in the cells,
      // so the attribute only lives while the viewport holds the focus that was moved off a removed row.
      this.parkFocusOnViewport(viewport);
    }
  }

  private parkFocusOnViewport(viewport: HTMLElement): void {
    this.clearParkedViewportFocus();

    viewport.tabIndex = -1;

    const onBlur = (): void => {
      // A window blur fires blur while the viewport stays the shadow root's active element.
      if (this.shadowRoot?.activeElement !== viewport) {
        this.clearParkedViewportFocus();
      }
    };

    viewport.addEventListener('blur', onBlur);

    this.parkedViewport = viewport;
    this.parkedViewportBlur = onBlur;

    viewport.focus();

    if (this.shadowRoot?.activeElement !== viewport) {
      this.clearParkedViewportFocus();
    }
  }

  private clearParkedViewportFocus(): void {
    this.parkedViewport?.removeAttribute('tabindex');

    if (this.parkedViewport !== null && this.parkedViewportBlur !== null) {
      this.parkedViewport.removeEventListener('blur', this.parkedViewportBlur);
    }

    this.parkedViewport = null;
    this.parkedViewportBlur = null;
  }

  private shouldRenderLeadingToggle(): boolean {
    return this.expandable && this.toggleAfterColumn === undefined && this.toggleCell === 'leading';
  }

  private shouldRenderTrailingToggle(): boolean {
    return this.expandable && this.toggleAfterColumn === undefined && this.toggleCell === 'trailing';
  }

  private shouldRenderToggleAfter(columnId: string): boolean {
    return this.expandable && this.toggleAfterColumn === columnId;
  }

  private leadingUtilityKeys(): string[] {
    const keys: string[] = [];

    if (this.shouldRenderLeadingToggle()) {
      keys.push(MndwTable.PIN_KEYS.expandLead);
    }

    if (this.selectable) {
      keys.push(MndwTable.PIN_KEYS.select);
    }

    if (this.canReorderRows) {
      keys.push(MndwTable.PIN_KEYS.drag);
    }

    return keys;
  }

  private computePinState(): PinState {
    const visible = this.effectiveColumns.filter((column) => !this.effectiveHidden.has(column.id));
    const pinnedData: (Column<Row> & {width: string})[] = [];
    let inactiveReason: PinState['inactiveReason'] = null;
    let inactiveColumnId: string | null = null;

    for (const column of visible) {
      if (column.sticky !== 'start') {
        break;
      }

      if (column.width === undefined) {
        inactiveReason = 'missing-width';
        inactiveColumnId = column.id;
        break;
      }

      pinnedData.push({...column, width: column.width});
    }

    if (inactiveReason === null) {
      const offending = visible.slice(pinnedData.length).find((column) => column.sticky === 'start');

      if (offending !== undefined) {
        inactiveReason = 'not-leading';
        inactiveColumnId = offending.id;
      }
    }

    const byKey = new Map<string, PinDescriptor>();

    if (pinnedData.length > 0) {
      const slots: {key: string; width: string}[] = [
        ...this.leadingUtilityKeys().map((key) => ({key, width: this.utilityWidth(key)})),
        ...pinnedData.map((column) => ({key: column.id, width: column.width})),
      ];
      const widthsSoFar: string[] = [];

      slots.forEach((slot, index) => {
        const inset = widthsSoFar.length === 0
          ? '0'
          : widthsSoFar.length === 1
          ? widthsSoFar[0]
          : `calc(${widthsSoFar.join(' + ')})`;

        byKey.set(slot.key, {insetInlineStart: inset, isLast: index === slots.length - 1});
        widthsSoFar.push(slot.width);
      });
    }

    return {byKey, inactiveReason, inactiveColumnId};
  }

  private applyStickyInactive(state: PinState): void {
    if (state.inactiveReason === null) {
      this.removeAttribute('data-mndw-sticky-inactive');

      this.warnedStickyReason = null;

      return;
    }

    this.setAttribute('data-mndw-sticky-inactive', state.inactiveReason);

    const signature = `${state.inactiveReason}:${state.inactiveColumnId ?? ''}`;

    if (this.warnedStickyReason !== signature) {
      this.warnedStickyReason = signature;

      console.warn(
        `<${MNDW_TABLE_TAG}> sticky column "${state.inactiveColumnId ?? ''}" inactive: ${state.inactiveReason}`,
      );
    }
  }

  private syncPinnedWidthWatch(): void {
    const viewport = this.viewportElement();

    if (this.pinState.byKey.size === 0 || viewport === null) {
      this.stopPinnedWidthWatch();

      return;
    }

    if (this.pinnedObservedViewport !== viewport) {
      this.stopPinnedWidthWatch();

      this.pinnedObservedViewport = viewport;
      this.pinnedResizeObserver = this.geometryProvider.createResizeObserver(this.handlePinnedWidthResize);

      if (this.pinnedResizeObserver !== null) {
        registerTableMeasurementTarget(viewport, {kind: 'viewport'});
        this.pinnedResizeObserver.observe(viewport);
      }
    }

    this.warnPinnedOverflow();
  }

  private stopPinnedWidthWatch(): void {
    this.pinnedResizeObserver?.disconnect();

    this.pinnedResizeObserver = null;
    this.pinnedObservedViewport = null;
  }

  private readonly handlePinnedWidthResize: ResizeObserverCallback = (): void => {
    this.warnPinnedOverflow();
  };

  // Pinning itself never changes with the width (the owner ruled out silent unpinning); the warning is only for the
  // author, once per table instance and set of pinned columns, however often the table is resized.
  private warnPinnedOverflow(): void {
    const viewport = this.pinnedObservedViewport;

    if (viewport === null || this.pinState.byKey.size === 0) {
      return;
    }

    const pinned: {id: string; width: string}[] = [];

    for (const column of this.effectiveColumns) {
      if (column.width !== undefined && !this.effectiveHidden.has(column.id) && this.pinState.byKey.has(column.id)) {
        pinned.push({id: column.id, width: column.width});
      }
    }

    const utilityWidth = Object.values(MndwTable.PIN_KEYS)
      .filter((key) => this.pinState.byKey.has(key))
      .reduce((total, key) => total + (pinnedWidthToPx(this.utilityWidth(key)) ?? 0), 0);
    const overflow = describePinnedOverflow(
      pinned,
      utilityWidth,
      this.geometryProvider.getViewportContentWidth(viewport),
    );

    if (overflow === null || this.warnedPinnedOverflows.has(overflow.signature)) {
      return;
    }

    this.warnedPinnedOverflows.add(overflow.signature);

    const name = this.label || this.caption || this.id;

    console.warn(`<${MNDW_TABLE_TAG}>${name === '' ? '' : ` "${name}"`} ${overflow.message}`);
  }

  private tableStyle(): string | typeof nothing {
    return this.minWidth === '' ? nothing : `min-width: ${this.minWidth};`;
  }

  private columnStyle(column: Column<Row>): string | typeof nothing {
    const pin = this.pinState.byKey.get(column.id);
    const parts: string[] = [];

    if (column.width !== undefined) {
      parts.push(`width: ${column.width};`);
    }

    if (pin !== undefined && column.width !== undefined) {
      parts.push(
        `min-width: ${column.width};`,
        `max-width: ${column.width};`,
        'box-sizing: border-box;',
        `inset-inline-start: ${pin.insetInlineStart};`,
      );
    }

    return parts.length === 0 ? nothing : parts.join(' ');
  }

  private pinClasses(key: string): string[] {
    const pin = this.pinState.byKey.get(key);

    if (pin === undefined) {
      return [];
    }

    return pin.isLast ? ['pinned', 'pinned-last'] : ['pinned'];
  }

  private utilityPinStyle(key: string): string | typeof nothing {
    const pin = this.pinState.byKey.get(key);
    const width = this.utilityWidth(key);

    if (pin === undefined) {
      return `width: ${width}; min-width: ${width}; max-width: ${width}; box-sizing: border-box;`;
    }

    return `width: ${width}; min-width: ${width}; max-width: ${width}; box-sizing: border-box; inset-inline-start: ${pin.insetInlineStart};`;
  }

  private columnSpan(): number {
    const visibleData = this.effectiveColumns.filter((column) => !this.effectiveHidden.has(column.id)).length;

    return (this.expandable ? 1 : 0)
      + (this.selectable ? 1 : 0)
      + (this.canReorderRows ? 1 : 0)
      + visibleData;
  }

  private utilityWidth(key: string): string {
    return key === MndwTable.PIN_KEYS.drag && this.reorderButtons ? '7.5rem' : MndwTable.UTILITY_COL_WIDTH;
  }

  private alignClassList(column: Column<Row>): string[] {
    const classes: string[] = [];

    if (column.align === 'end') {
      classes.push('align-end');
    }

    if (column.align === 'center') {
      classes.push('align-center');
    }

    if (column.nowrap === true) {
      classes.push('nowrap');
    }

    return classes;
  }

  private resolveLabels(): MndwTableLabels {
    return {...defaultLabels(), ...this.labels};
  }

  private rowName(row: Row, index: number): string {
    return this.rowLabel?.(row) ?? this.resolveLabels().rowFallback(index + 1);
  }

  private sameSortState(left: SortState | null, right: SortState | null): boolean {
    return left?.columnId === right?.columnId && left?.direction === right?.direction;
  }

  private logicalRowCount(): number {
    const expandedKeys = this.expandedSet();
    const validKeys = new Set(this.displayRows.map((row) => resolveRowKey(this.rowKey, row)));
    const detailCount = [...expandedKeys].filter((key) => validKeys.has(key)).length;

    return 1 + this.displayRows.length + detailCount;
  }

  private logicalRowIndex(key: string, detail: boolean): number {
    let rowIndex = 2;
    const expandedKeys = this.expandedSet();

    for (const row of this.displayRows) {
      const rowKey = resolveRowKey(this.rowKey, row);

      if (rowKey === key) {
        return detail ? rowIndex + 1 : rowIndex;
      }

      rowIndex += 1;

      if (expandedKeys.has(rowKey)) {
        rowIndex += 1;
      }
    }

    return rowIndex;
  }

  private locale(): string {
    return document.documentElement.lang || 'en';
  }

  private isAllSelected(): boolean {
    return selectAllState(this.selectedKeySet, this.displayRows.map((row) => resolveRowKey(this.rowKey, row)))
      === 'all';
  }

  private isIndeterminate(): boolean {
    return selectAllState(this.selectedKeySet, this.displayRows.map((row) => resolveRowKey(this.rowKey, row)))
      === 'indeterminate';
  }

  private emitErrorIfChanged(): void {
    const signature = JSON.stringify(this.violations);

    if (signature === this.lastViolationSignature) {
      return;
    }

    this.lastViolationSignature = signature;

    if (this.violations.length === 0) {
      return;
    }

    this.dispatchEvent(
      new CustomEvent<MndwErrorDetail>(MNDW_ERROR_EVENT, {...EVENT_OPTIONS, detail: {violations: this.violations}}),
    );
  }

  private readonly handleCheckboxChange = (event: Event): void => {
    const target = (event.composedPath()[0] ?? null) as HTMLElement | null;

    if (target === null) {
      return;
    }

    if (target.hasAttribute('data-select-all')) {
      const keys = this.displayRows.map((row) => resolveRowKey(this.rowKey, row));
      const next = toggleSelectAll(this.selected, keys);

      this.dispatchEvent(
        new CustomEvent<MndwSelectionChangeDetail>(
          MNDW_SELECTION_CHANGE_EVENT,
          {
            ...EVENT_OPTIONS,
            detail: {selected: next},
          },
        ),
      );

      return;
    }

    const rowKey = target.getAttribute('data-row-key');

    if (rowKey !== null) {
      const next = toggleKey(this.selected, rowKey);

      this.dispatchEvent(
        new CustomEvent<MndwSelectionChangeDetail>(
          MNDW_SELECTION_CHANGE_EVENT,
          {
            ...EVENT_OPTIONS,
            detail: {selected: next},
          },
        ),
      );
    }
  };

  private rowKeyFromPath(path: readonly EventTarget[]): string | null {
    const row = path.find((node): node is HTMLElement =>
      node instanceof HTMLElement
      && node.getAttribute('part') === 'row'
      && node.getRootNode() === this.shadowRoot
    );
    const key = row?.getAttribute('data-row-key') ?? null;

    return key === null || key === '' ? null : key;
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      this.pointerPress = null;
      this.pointerTravel = null;

      return;
    }

    this.pointerPress = {clientX: event.clientX, clientY: event.clientY};
    this.pointerTravel = null;
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    if (this.pointerPress === null) {
      return;
    }

    this.pointerTravel = pointerDistance(this.pointerPress, {clientX: event.clientX, clientY: event.clientY});
    this.pointerPress = null;
  };

  private readonly handlePointerCancel = (): void => {
    this.pointerPress = null;
    this.pointerTravel = null;
  };

  private readonly handleClick = (event: Event): void => {
    const path = event.composedPath();
    const target = path.find((node): node is HTMLElement => node instanceof HTMLElement) ?? null;
    const expandToggle = target?.closest?.('[part="expand-toggle"]');
    const rowKey = this.rowKeyFromPath(path);
    const pressPoint = this.pointerPress;
    const pressTravel = this.pointerTravel;

    this.pointerPress = null;
    this.pointerTravel = null;

    if (expandToggle !== null && expandToggle !== undefined) {
      this.emitExpand(expandToggle.getAttribute('data-expand-key') ?? '');

      return;
    }

    if (this.activateOn === 'row' && rowKey !== null && !isRowControl(path)) {
      const primaryClick = !(event instanceof MouseEvent) || event.button === 0;
      const clickPoint = event instanceof MouseEvent
        ? {clientX: event.clientX, clientY: event.clientY}
        : null;
      const travel = pressTravel ?? (pressPoint === null || clickPoint === null
        ? 0
        : pointerDistance(pressPoint, clickPoint));

      if (primaryClick && travel < ROW_ACTIVATION_TRAVEL_PX && !hasTextSelection(this.ownerDocument)) {
        this.emitActivate(rowKey);
      }
    }

    if (this.expandable && this.expandOn === 'row' && rowKey !== null && !isRowControl(path)) {
      this.emitExpand(rowKey);
    }

    const sortButton = target?.closest?.('[data-sort-column]');

    if (sortButton !== null && sortButton !== undefined) {
      this.activateSort(sortButton.getAttribute('data-sort-column') ?? '');

      return;
    }

    const columnMenuTrigger = target?.closest?.('[part="column-menu-trigger"]');

    if (columnMenuTrigger instanceof HTMLElement) {
      this.openColumnMenu(columnMenuTrigger);
    }
  };

  private emitActivate(key: string): void {
    this.dispatchEvent(
      new CustomEvent<MndwRowActivateDetail>(
        MNDW_ROW_ACTIVATE_EVENT,
        {
          ...EVENT_OPTIONS,
          detail: {key},
        },
      ),
    );
  }

  private emitExpand(key: string): void {
    const expanded = new Set(this.expanded);

    if (expanded.has(key)) {
      expanded.delete(key);
    } else {
      expanded.add(key);
    }

    this.dispatchEvent(
      new CustomEvent<MndwRowExpandDetail>(
        MNDW_ROW_EXPAND_EVENT,
        {
          ...EVENT_OPTIONS,
          detail: {expanded: [...expanded]},
        },
      ),
    );
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    const menuTrigger = event.composedPath().find((node): node is HTMLElement =>
      node instanceof HTMLElement && node.getAttribute('part') === 'column-menu-trigger'
    );

    if (menuTrigger && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      this.openColumnMenu(menuTrigger, event.key === 'ArrowUp' ? 'last' : 'first');

      return;
    }
  };

  private activateSort(columnId: string): void {
    const column = this.effectiveColumns.find((candidate) => candidate.id === columnId);

    if (column?.sortable !== true) {
      return;
    }

    const next = nextSortState(this.sort, columnId);

    this.dispatchEvent(
      new CustomEvent<MndwSortChangeDetail>(
        MNDW_SORT_CHANGE_EVENT,
        {
          ...EVENT_OPTIONS,
          detail: {sort: next},
        },
      ),
    );
  }

  /** @internal */
  public applyColumnVisibility(hidden: string[]): void {
    this.dispatchEvent(
      new CustomEvent<MndwColumnVisibilityChangeDetail>(
        MNDW_COLUMN_VISIBILITY_CHANGE_EVENT,
        {
          ...EVENT_OPTIONS,
          detail: {hidden},
        },
      ),
    );
  }

  public getVisibleColumnIds(): string[] {
    return this.effectiveColumns.filter((column) => !this.effectiveHidden.has(column.id)).map((column) => column.id);
  }

  public scrollToRow(key: string, options: ScrollToRowOptions = {}): boolean {
    const rowExists = this.displayRows.some((row) => resolveRowKey(this.rowKey, row) === key);

    if (!rowExists) {
      return false;
    }

    const viewport = this.viewportElement();
    const header = this.headerElement();

    if (viewport === null || header === null) {
      return false;
    }

    const virtualizer = this.getVirtualizer();

    virtualizer.configure({estimatedRowHeight: this.normalizedEstimatedRowHeight(), detailEstimate: 160});
    virtualizer.setRows(
      this.displayRows.map((row) => resolveRowKey(this.rowKey, row)),
      this.expandedSet(),
    );

    const align = options.align ?? 'nearest';
    const target = this.rowScrollTarget(viewport, header, key, align);

    if (target === undefined) {
      return false;
    }

    if (this.isVirtualRenderingActive()) {
      this.pendingScrollTarget = {key, align};
    }

    this.writeBodyScrollOffset(viewport, header, target.bodyOffset, target.inset);
    this.updateVirtualWindow();

    if (this.isVirtualRenderingActive()) {
      this.requestUpdate();
    }

    return true;
  }

  private openColumnMenu(trigger: HTMLElement, initialFocus: 'first' | 'last' = 'first'): void {
    if (this.menuLayer !== null) {
      return;
    }

    const options: MndwColumnMenuOption[] = this.effectiveColumns
      .filter((column) => column.hideable !== false)
      .map((column) => ({id: column.id, label: column.label}));
    const generation = ++this.menuOpenGeneration;

    const layer = getOverlayProvider().open({
      anchor: trigger,
      presentation: 'popover',
      className: this.columnMenuPanelClass || undefined,
      trapFocus: false,
    });

    const menu = document.createElement(MNDW_COLUMN_MENU_TAG);

    menu.columns = options;
    menu.hiddenColumns = [...this.effectiveHidden];
    menu.initialFocus = initialFocus;

    menu.addEventListener(MNDW_COLUMN_MENU_CHECK_EVENT, this.onColumnMenuCheck);
    menu.addEventListener('mndwpaneldismiss', this.onColumnMenuDismiss);
    layer.contentElement.appendChild(menu);

    this.menuLayer = layer;
    this.menuTrigger = trigger;
    this.columnMenuOpen = true;

    void menu.updateComplete.then(() => {
      if (this.menuLayer === layer) {
        layer.reposition();

        this.cancelMenuFocusRetry = focusWithinWithRetry(
          menu,
          () => menu.focusInitialOption(),
          () => this.menuLayer === layer,
          () => {},
        );
      }
    });

    void layer.closed.then((reason) => {
      const isCurrentLayer = this.menuLayer === layer;

      if (isCurrentLayer) {
        this.forgetColumnMenu();
      }

      const restoreFocus = generation === this.menuOpenGeneration
        && (isCurrentLayer || this.menuLayer === null)
        && (
          reason === 'escape'
          || (reason === 'api' && this.menuApiCloseHadFocus.get(layer) === true)
        );

      if (restoreFocus) {
        this.restoreColumnMenuFocus(trigger);
      }
    });
  }

  private closeColumnMenu(restoreFocusOnApiClose = true): void {
    const layer = this.menuLayer;

    if (layer !== null) {
      this.menuApiCloseHadFocus.set(
        layer,
        restoreFocusOnApiClose && composedContains(layer.contentElement, document.activeElement),
      );
      layer.close();
    }

    this.forgetColumnMenu();
  }

  private restoreColumnMenuFocus(trigger: HTMLElement): void {
    const currentTrigger = this.shadowRoot?.querySelector<HTMLElement>('[part="column-menu-trigger"]') ?? trigger;

    if (this.isConnected && currentTrigger.isConnected && deepActiveElement() !== currentTrigger) {
      currentTrigger.focus();
    }
  }

  private forgetColumnMenu(): void {
    this.cancelMenuFocusRetry?.();

    this.cancelMenuFocusRetry = null;
    this.menuLayer = null;
    this.menuTrigger = null;
    this.columnMenuOpen = false;
  }

  private readonly onColumnMenuCheck = (event: Event): void => {
    const hidden = (event as CustomEvent<MndwColumnMenuCheckDetail>).detail.hidden;

    if (this.hiddenColumns !== undefined) {
      this.applyColumnVisibility(hidden);

      return;
    }

    this.visibilityState.applyInternal(hidden);

    this.internalVisibilityNeedsReconcile = true;

    this.requestUpdate();
    this.applyColumnVisibility(hidden);
  };

  private readonly onColumnMenuDismiss = (event: Event): void => {
    const detail = (event as CustomEvent<MndwPanelDismissDetail>).detail;
    const layer = this.menuLayer;

    if (detail.defer && layer) {
      const trigger = this.menuTrigger;
      const generation = this.menuOpenGeneration;
      const tabDestination = trigger === null ? null : this.tabDestination(trigger, detail.tabDirection ?? 'forward');

      window.setTimeout(
        () => {
          if (this.menuLayer === layer) {
            this.closeColumnMenu(false);

            if (tabDestination !== null) {
              void layer.closed.then(() => {
                if (generation === this.menuOpenGeneration && tabDestination.isConnected) {
                  tabDestination.focus();
                }
              });
            }
          }
        },
        0,
      );

      return;
    }

    const trigger = this.menuTrigger;

    this.closeColumnMenu();

    if (detail.restoreFocus) {
      trigger?.focus();
    }
  };

  private tabDestination(trigger: HTMLElement, direction: 'backward' | 'forward'): HTMLElement | null {
    const tabbable = tabbableElements(document.body);
    const triggerIndex = tabbable.indexOf(trigger);

    if (triggerIndex < 0 || tabbable.length < 2) {
      return null;
    }

    const offset = direction === 'forward' ? 1 : -1;
    const index = (triggerIndex + offset + tabbable.length) % tabbable.length;

    return tabbable[index] ?? null;
  }
}

export type MndwTableElement = MndwTable<unknown>;

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-table': MndwTable<unknown>;
  }
}
