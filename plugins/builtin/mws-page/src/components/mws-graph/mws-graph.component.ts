import {
  AfterViewInit,
  ApplicationRef,
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  HostBinding,
  HostListener,
  type OnDestroy,
  ViewChild,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import * as d3 from 'd3';
import type {BandLoadResult, NodeLoadResult} from '../../domain/mws/airtime-load';
import type {MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlertsById} from '../../domain/mws/node-alerts-map';
import {findNodeById, hasUpdate} from '../../domain/mws/map-builder';
import type {PositionsLoadOutcome} from '../../services/node-position.store';
import type {ExtraFeaturesAvailability} from '../../services/mwsd-status.service';
import {RssiThresholdsStore} from '../../services/rssi-thresholds.store';
import {LoadThresholdsStore} from '../../services/load-thresholds.store';
import {NodeLoadService} from '../../services/node-load.service';
import {
  COLUMN_GAP,
  COLUMN_MARGIN,
  COLUMN_MAX_WIDTH,
  DEFAULT_LAYOUT_CONFIG,
  type GraphLayout,
  type GraphLayoutConfig,
  NODE_ROW_CLEARANCE,
  type PositionedEdge,
  type PositionedNode,
  layoutColumn,
  layoutConfigFor,
  layoutForest,
  topologySignature,
} from './graph-layout';
import {
  type LoadLine,
  bandLoadLine,
  busierBand,
  edgeLinkValue,
  edgeTooltip,
  edgeType,
  higherLoadLine,
  linkQuality,
  loadLine,
} from './link-quality';
import {OVERLAY, TRANSLATOR} from '../../tokens';
import {getNodeStatusLabels} from '../../status-labels';
import {type MndwIconName, mndwIconHref, subscribeMndwIconSprite} from '@mndw/ui';
import {dragPosition, isClickWithinSlop} from './graph-interaction';
import {
  type GraphSelectionState,
  NODE_CARD_TOP,
  columnEdgePath,
  columnTrunkPath,
  edgeLabelPosition,
  edgePath,
  effectivePosition,
  nodeClass,
  pathSelectionClass,
} from './graph-rendering';
import {NODE_TEXT_INSET, nodeBodyHeight, nodeIconBox, nodeIconsWidth, nodeLineY, nodeNameY} from './node-card-geometry';
import {openMapSettingsDialog} from '../../open-map-settings-dialog';

export const FIT_PADDING = 40;
export const CLICK_SLOP = 4;
/** Room above the first block of a column for the word "controller" at the normal text size. */
const COLUMN_TOP_MIN = 24;
/** Room under the last block of a column for the zoom buttons, before they are measured. */
const COLUMN_BOTTOM_MIN = 64;
/** Space between the last block and the zoom buttons when the column is moved to its end. */
const COLUMN_CONTROL_GAP = 8;
const MAX_TEXT_FIT_RETRIES = 2;
const NAME_AVERAGE_GLYPH_WIDTH = 8.5;
const DETAIL_AVERAGE_GLYPH_WIDTH = 7.5;
const LOAD_AVERAGE_GLYPH_WIDTH = 6;
/** The root font size the sizes of a block are written for. */
const BASE_FONT_SIZE = 16;

interface Position {
  x: number;
  y: number;
}

interface DragState {
  id: string;
  origin: Position;
  pointerOrigin: Position;
  screenOrigin: Position;
  rowShift: number;
  moved: boolean;
}

interface ColumnRoom {
  /** Left side and bottom of the "Settings" button in the map. */
  settingsLeft: number;
  settingsBottom: number;
  /** Height at the bottom of the map taken by the zoom buttons. */
  bottom: number;
}

interface NodeIcon {
  name: MndwIconName;
  label: string;
  color: string;
}

interface NodeLoadBand {
  band: 'wifi24' | 'wifi5';
  result: BandLoadResult;
}

/** Keeps an offset between `last` and `first`; content that fits the map (`last >= first`) stays at `first`. */
function clampOffset(offset: number, first: number, last: number): number {
  return last >= first ? first : Math.min(first, Math.max(last, offset));
}

/** How far to move [start, end] to bring it inside [min, max]; its start wins when it is longer. */
function shiftInto(start: number, end: number, min: number, max: number): number {
  if (start < min || end - start > max - min) {
    return min - start;
  }

  return end > max ? max - end : 0;
}

function isNarrow(width: number): boolean {
  return width > 0 && width < COLUMN_MAX_WIDTH;
}

function truncateTextByEstimatedWidth(value: string, maxWidth: number, averageGlyphWidth: number): string {
  const maxCharacters = Math.floor(maxWidth / averageGlyphWidth);

  if (value.length <= maxCharacters) {
    return value;
  }

  if (maxCharacters < 1) {
    return '';
  }

  return `${value.slice(0, maxCharacters - 1)}…`;
}

/** The first wording that fits whole; the last one, cut with "…" if need be, when none does. */
function fitSvgTextChoice(
  element: SVGTextElement,
  wordings: string[],
  maxWidth: number,
  averageGlyphWidth: number,
): {text: string; pending: boolean} {
  let fit = {text: '', pending: false};

  for (const wording of wordings) {
    fit = truncateSvgText(element, wording, maxWidth, averageGlyphWidth);

    if (fit.text === wording) {
      return fit;
    }
  }

  return fit;
}

function truncateSvgText(
  element: SVGTextElement,
  value: string,
  maxWidth: number,
  averageGlyphWidth: number,
): {text: string; pending: boolean} {
  const fallback = (): {text: string; pending: boolean} => ({
    text: truncateTextByEstimatedWidth(value, maxWidth, averageGlyphWidth),
    pending: true,
  });

  if (value === '') {
    return {text: '', pending: false};
  }

  if (typeof element.getComputedTextLength !== 'function') {
    return fallback();
  }

  const widthOf = (text: string): number | null => {
    element.textContent = text;

    try {
      const width = element.getComputedTextLength();

      return Number.isFinite(width) && (width > 0 || text === '') ? width : null;
    } catch {
      return null;
    }
  };

  const fullWidth = widthOf(value);

  if (fullWidth === null) {
    return fallback();
  }

  if (fullWidth <= maxWidth) {
    return {text: value, pending: false};
  }

  let low = 0;
  let high = value.length - 1;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidateWidth = widthOf(`${value.slice(0, middle)}…`);

    if (candidateWidth === null) {
      return fallback();
    }

    if (candidateWidth <= maxWidth) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }

  const result = `${value.slice(0, low)}…`;

  return widthOf(result) === null ? fallback() : {text: result, pending: false};
}

@Component({
  selector: 'mws-map-graph',
  standalone: true,
  template: `
    <div class="graph-settings-controls">
      <mndw-button
        #settingsButton
        variant="secondary"
        type="button"
        class="graph-action settings-button"
        aria-haspopup="dialog"
        [attr.aria-label]="t('graph.settings-title')"
        [attr.title]="t('graph.settings-title')"
        (click)="openSettings()"
      ><mndw-icon name="settings"></mndw-icon>{{ t('graph.settings-button') }}</mndw-button>
    </div>
    <div class="graph-view-controls" role="group" [attr.aria-label]="t('graph.view-controls')">
      <mndw-button
        variant="secondary"
        [attr.aria-label]="t('action.zoom-in')"
        [attr.title]="t('action.zoom-in')"
        (click)="zoomIn()"
      ><mndw-icon name="plus"></mndw-icon></mndw-button>
      <mndw-button
        variant="secondary"
        [attr.aria-label]="t('action.zoom-out')"
        [attr.title]="t('action.zoom-out')"
        (click)="zoomOut()"
      ><mndw-icon name="minus"></mndw-icon></mndw-button>
      <mndw-button
        variant="secondary"
        [attr.aria-label]="column() ? t('action.to-controller') : t('action.fit')"
        [attr.title]="column() ? t('action.to-controller') : t('action.fit')"
        (click)="recenter()"
      ><mndw-icon name="locate"></mndw-icon></mndw-button>
      @if (!column()) {
        <div class="graph-action-group">
          @if (editMode()) {
            <mndw-button variant="primary" class="graph-action" [attr.aria-label]="t('action.auto-layout')" (click)="requestAutoLayout()">{{ t('action.auto-layout') }}</mndw-button>
            <mndw-button variant="primary" class="graph-action" [attr.aria-label]="t('action.done')" (click)="requestDoneEditing()">{{ t('action.done') }}</mndw-button>
          }
          <mndw-button
            variant="secondary"
            type="button"
            class="graph-action rearrange-button"
            [attr.aria-label]="t('action.rearrange')"
            [attr.aria-pressed]="editMode()"
            [disabled]="editMode()"
            (click)="toggleEditMode()"
          ><mndw-icon name="pencil"></mndw-icon>{{ t('action.rearrange') }}</mndw-button>
        </div>
      }
    </div>
    <svg #svg class="mws-graph" role="group" [attr.aria-label]="t('graph.topology')" tabindex="0"></svg>
  `,
  styleUrls: ['./mws-graph.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class MwsGraphComponent implements AfterViewInit, OnDestroy {
  private readonly translator = inject(TRANSLATOR);
  private readonly thresholdsStore = inject(RssiThresholdsStore);
  private readonly loadStore = inject(LoadThresholdsStore);
  private readonly loads = inject(NodeLoadService);
  private readonly overlay = inject(OVERLAY);
  private readonly appRef = inject(ApplicationRef);

  /** The map is too narrow for the levels side by side. */
  private readonly narrow = signal(false);

  /**
   * A narrow map is drawn as a column, except while it is being rearranged: the person finishes editing first, and
   * the column comes when they press "Done".
   */
  protected readonly column = computed(() => this.narrow() && !this.editMode());

  public readonly roots = input.required<MwsNode[]>();

  public readonly alerts = input<NodeAlertsById>(new Map());

  public readonly nodePositions = input<ReadonlyMap<string, Position>>(new Map());

  public readonly positionsLoadOutcome = input<PositionsLoadOutcome>('pending');

  public readonly extraFeaturesAvailability = input<ExtraFeaturesAvailability>('checking');

  public readonly editMode = input(false);

  public readonly selectedNodeId = input<string | null>(null);

  public readonly nodeSelected = output<string>();

  public readonly nodePositionChanged = output<Position & {id: string}>();

  public readonly editModeToggled = output<void>();

  public readonly autoLayoutRequested = output<void>();

  public readonly doneEditingRequested = output<void>();

  @HostBinding('class.editing')
  public get editingClass(): boolean {
    return this.editMode();
  }

  @ViewChild('svg', {static: true})
  private svgRef?: ElementRef<SVGSVGElement>;

  @ViewChild('settingsButton', {static: true})
  private settingsButtonRef?: ElementRef<HTMLElement>;

  private svg: d3.Selection<SVGSVGElement, unknown, null, undefined> | null = null;
  private zoomGroup: d3.Selection<SVGGElement, unknown, null, undefined> | null = null;
  private zoom: d3.ZoomBehavior<SVGSVGElement, unknown> | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private unsubscribeIconSprite: (() => void) | null = null;
  private pendingNodeTextFit = false;
  /** Root font size over 16 px (1 at the normal size): the text of a block is in rem, its geometry grows with it. */
  private textScale = 1;
  private textFitFrame: number | null = null;
  private textFitRetryCount = 0;
  private destroyed = false;
  private lastTopologySignature: string | null = null;
  private layout: GraphLayout | null = null;
  private previousPositionsLoadOutcome: PositionsLoadOutcome = 'pending';
  private initialPositionFit = false;
  private pendingFit = false;
  private forceFit = false;
  private userAdjusted = false;
  private dragState: DragState | null = null;
  private readonly dragPositions = new Map<string, Position>();
  private skippedChangeDuringDrag = false;
  private pointerNodeId: string | null = null;
  private focusNodeId: string | null = null;
  private activeSource: 'pointer' | 'focus' | null = null;
  /** The width of the map the column was last put at its start for; 0 when it is not placed. */
  private columnWidth = 0;
  private columnRoom: ColumnRoom = {settingsLeft: Infinity, settingsBottom: 0, bottom: COLUMN_BOTTOM_MIN};

  private readonly inputEffect = effect(() => {
    this.roots();
    this.alerts();
    this.nodePositions();
    this.positionsLoadOutcome();
    this.extraFeaturesAvailability();
    this.thresholdsStore.thresholds();
    this.loadStore.settings();
    this.loads.results();
    void this.translator.locale;

    const editMode = this.editMode();

    this.selectedNodeId();

    if (editMode) {
      this.clearHoverState();
    }

    if (this.dragState !== null) {
      this.skippedChangeDuringDrag = true;

      return;
    }

    this.reconcileDragPositions();
    this.render();
  });

  public ngAfterViewInit(): void {
    const svgElement = this.svgRef?.nativeElement;

    if (svgElement === undefined) {
      return;
    }

    this.svg = d3.select(svgElement);
    this.zoomGroup = this.svg.append('g');
    this.unsubscribeIconSprite = subscribeMndwIconSprite(() => this.refreshNodeIconHrefs());

    this.zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.1, 10])
      .constrain((transform) => this.column() ? this.constrainColumn(transform) : transform)
      .on(
        'start',
        (event) => {
          if (event.sourceEvent !== null && event.sourceEvent !== undefined) {
            svgElement.focus({preventScroll: true});

            this.userAdjusted = true;
          }
        },
      )
      .on(
        'zoom',
        (event) => {
          this.zoomGroup?.attr('transform', event.transform.toString());
          this.zoomGroup?.classed('zoom-hide-indicators', event.transform.k < 0.4);
        },
      );

    this.svg.call(this.zoom);
    this.observeResize(svgElement);
    this.render();

    const fontsReady = document.fonts?.ready;

    if (fontsReady !== undefined) {
      void fontsReady.then(() => this.refitPendingNodeText());
    }
  }

  public ngOnDestroy(): void {
    this.destroyed = true;

    this.cancelTextFitRetry();
    this.unsubscribeIconSprite?.();

    this.unsubscribeIconSprite = null;

    this.resizeObserver?.disconnect();

    this.resizeObserver = null;

    this.svg?.on('.zoom', null);
  }

  public resetView(): void {
    this.userAdjusted = false;
    this.forceFit = true;

    if (this.nodePositions().size === 0) {
      this.render();
    }
  }

  @HostListener('keydown', ['$event'])
  public onHostKeydown(event: KeyboardEvent): void {
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      this.zoomIn();
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      this.zoomOut();
    } else if (event.key === '0') {
      event.preventDefault();

      this.userAdjusted = false;

      this.fitToContent(true);
    }
  }

  public zoomIn(): void {
    this.userAdjusted = true;

    this.zoomBy(1.4);
  }

  public zoomOut(): void {
    this.userAdjusted = true;

    this.zoomBy(1 / 1.4);
  }

  public toggleEditMode(): void {
    this.editModeToggled.emit();
  }

  public requestAutoLayout(): void {
    this.autoLayoutRequested.emit();
  }

  public requestDoneEditing(): void {
    this.doneEditingRequested.emit();
  }

  public recenter(): void {
    this.userAdjusted = false;

    this.fitToContent(true);
  }

  protected openSettings(): void {
    this.settingsButtonRef?.nativeElement.focus();
    openMapSettingsDialog(this.overlay, this.appRef, this.t('graph.settings-title'));
  }

  private observeResize(svgElement: SVGSVGElement): void {
    const host = svgElement.parentElement ?? svgElement;

    this.resizeObserver = new ResizeObserver(() => {
      const {width, height} = this.geometry(host, svgElement);

      this.svg?.attr('width', width).attr('height', height);
      this.followTextScale();
      this.followSize(width);

      if (this.pendingFit && width > 0 && height > 0) {
        this.pendingFit = false;

        this.fitToContent(false);
      }

      if (this.pendingNodeTextFit && width > 0 && height > 0) {
        this.fitNodeText();
      }
    });

    this.resizeObserver.observe(host);

    // The buttons are measured to leave room for them; they have their size only after they are upgraded.
    for (const control of [this.settingsButtonRef?.nativeElement, host.querySelector('.graph-view-controls')]) {
      if (control !== undefined && control !== null) {
        this.resizeObserver.observe(control);
      }
    }

    const {width, height} = this.geometry(host, svgElement);

    this.svg?.attr('width', width).attr('height', height);
    this.narrow.set(isNarrow(width));
  }

  /** A larger or smaller text size changes the room a block needs; the map is drawn again for it. */
  private followTextScale(): void {
    if (this.layout !== null && this.readTextScale() !== this.textScale) {
      this.render();
    }
  }

  private readTextScale(): number {
    const root = this.svgRef?.nativeElement.ownerDocument.documentElement;
    const size = root === undefined ? Number.NaN : Number.parseFloat(getComputedStyle(root).fontSize);

    return Number.isFinite(size) && size > BASE_FONT_SIZE ? size / BASE_FONT_SIZE : 1;
  }

  /**
   * Only a change of the width draws the column again and puts it back at the start. A change of the height (the
   * bars of the browser slide away, the keyboard opens) keeps the place, within the new limits. A hidden tab has no
   * width: the drawing and the place stay as they are until it is shown again.
   */
  private followSize(width: number): void {
    if (width <= 0) {
      return;
    }

    this.narrow.set(isNarrow(width));

    if (this.needsPlacing(this.column(), width)) {
      this.render();
    } else if (this.column()) {
      this.followRoom();
    }
  }

  private zoomBy(factor: number): void {
    if (this.svg === null || this.zoom === null) {
      return;
    }

    const zoom = this.zoom;

    this.svg.call((selection) => zoom.scaleBy(selection, factor));
  }

  private render(): void {
    const group = this.zoomGroup;

    if (group === null) {
      return;
    }

    const column = this.column();

    this.textScale = this.readTextScale();

    // In a hidden tab the map has no width; new data is then laid out for the width it had.
    const width = column ? this.viewport().width || this.columnWidth : 0;
    const signature = this.layoutSignature(width);
    const topologyChanged = signature !== this.lastTopologySignature;

    if (topologyChanged || this.layout === null) {
      this.layout = column
        ? layoutColumn(this.roots(), width, this.bodyHeight(), this.layoutConfig(), COLUMN_GAP * this.textScale)
        : layoutForest(
          this.roots(),
          this.layoutConfig(),
          this.bodyHeight(),
          NODE_ROW_CLEARANCE * this.textScale,
        );
      this.lastTopologySignature = signature;
    } else {
      this.repointLayout(this.layout);
    }

    const layout = this.layout;

    this.renderEdges(group, layout.edges);
    this.renderNodes(group, layout.nodes);
    this.renderEdgeLabels(group, layout.edges);

    const positionLoadFinished = !this.initialPositionFit
      && this.previousPositionsLoadOutcome === 'pending'
      && this.positionsLoadOutcome() !== 'pending';

    this.previousPositionsLoadOutcome = this.positionsLoadOutcome();

    if (positionLoadFinished) {
      this.initialPositionFit = true;
    }

    // A column goes back to its start when it appears and when the map gets another width, and only then: new data
    // (a node goes offline, a client joins) leaves the view where the person put it. The positions they arranged
    // for the wide map play no part in a column, so loading them does not move it either.
    const placeAgain = this.needsPlacing(column, width);

    if (placeAgain) {
      this.userAdjusted = false;

      if (!column) {
        this.columnWidth = 0;
      }
    }

    const shouldFit = placeAgain || (!column && (
      this.forceFit
      || (topologyChanged && !this.userAdjusted)
      || (positionLoadFinished && this.positionsLoadOutcome() === 'applied' && !this.userAdjusted)
    ));

    if (shouldFit) {
      this.fitToContent(false);

      if (!this.pendingFit) {
        this.forceFit = false;
      }
    } else if (column) {
      this.followRoom();
    }
  }

  /** A column is placed when it first has blocks and when the map gets another width; the tree, when it returns. */
  private needsPlacing(column: boolean, width: number): boolean {
    return column ? width !== this.columnWidth : this.columnWidth !== 0;
  }

  private layoutSignature(width: number): string {
    return `${topologySignature(this.roots())}\n#${this.bodyHeight()}\n#${width}`;
  }

  private repointLayout(layout: GraphLayout): void {
    const current = new Map<string, MwsNode>();
    const visit = (node: MwsNode): void => {
      current.set(node.id, node);

      for (const child of node.children) {
        visit(child.node);
      }
    };

    for (const root of this.roots()) {
      visit(root);
    }

    const nodes = layout.nodes.filter((positioned) => current.has(positioned.node.id));
    const byId = new Map(nodes.map((positioned) => [positioned.node.id, positioned]));

    for (const positioned of nodes) {
      const node = current.get(positioned.node.id);

      if (node !== undefined) {
        positioned.node = node;
      }
    }

    layout.nodes = nodes;
    layout.edges = layout.edges
      .map((edge) => ({
        source: byId.get(edge.source.node.id),
        target: byId.get(edge.target.node.id),
      }))
      .filter((edge): edge is PositionedEdge => edge.source !== undefined && edge.target !== undefined);
  }

  private renderEdges(
    group: d3.Selection<SVGGElement, unknown, null, undefined>,
    edges: PositionedEdge[],
  ): void {
    const selected = this.selectionState();
    const thresholds = this.thresholdsStore.thresholds();
    const lastChildEdges = new Map<string, PositionedEdge>();

    if (this.column()) {
      for (const edge of edges) {
        lastChildEdges.set(edge.source.node.id, edge);
      }
    }

    group.selectAll<SVGPathElement, PositionedEdge>('path.trunk')
      .data([...lastChildEdges.values()], (edge) => edge.source.node.id)
      .join((enter) => enter.insert('path', ':first-child'))
      .attr('class', 'trunk')
      .attr('d', (edge) => columnTrunkPath(edge, this.sourceOffset(), this.layoutConfig().nodeWidth));

    group.selectAll<SVGPathElement, PositionedEdge>('path.edge')
      .data(edges, (edge) => `${edge.source.node.id}->${edge.target.node.id}`)
      .join((enter) => {
        const path = enter.append('path');

        path.append('title');

        return path;
      })
      .attr(
        'class',
        (edge) => {
          const pathClass = pathSelectionClass(edge, selected);

          return ['edge', edgeType(edge.target.node), linkQuality(edge.target.node, thresholds), pathClass]
            .filter((value) => value !== '')
            .join(' ');
        },
      )
      .attr('d', (edge) => this.edgeGeometry(edge))
      .select('title')
      .text((edge) => edgeTooltip(this.translator, edge.target.node));
  }

  private renderEdgeLabels(
    group: d3.Selection<SVGGElement, unknown, null, undefined>,
    edges: PositionedEdge[],
  ): void {
    const labelled = this.showSpeed()
      ? edges.filter((edge) => edgeLinkValue(this.translator, edge.target.node) !== null)
      : [];
    const layer = group.selectAll<SVGGElement, null>('g.edge-labels')
      .data([null])
      .join('g')
      .attr('class', 'edge-labels')
      .raise();

    layer.selectAll<SVGTextElement, PositionedEdge>('text.edge-label')
      .data(labelled, (edge) => `${edge.source.node.id}->${edge.target.node.id}`)
      .join('text')
      .attr('class', 'edge-label')
      .attr('aria-hidden', 'true')
      .attr('data-target-id', (edge) => edge.target.node.id)
      .attr('x', (edge) => edgeLabelPosition(this.positionOf(edge.target), this.layoutConfig().nodeWidth).x)
      .attr('y', (edge) => edgeLabelPosition(this.positionOf(edge.target), this.layoutConfig().nodeWidth).y)
      .text((edge) => edgeLinkValue(this.translator, edge.target.node) ?? '');
  }

  private edgeGeometry(edge: PositionedEdge): string {
    const positions = {source: this.positionOf(edge.source), target: this.positionOf(edge.target)};

    if (this.column()) {
      return columnEdgePath(positions, this.layoutConfig().nodeWidth);
    }

    return edgePath(
      positions,
      {source: this.sourceOffset(), target: DEFAULT_LAYOUT_CONFIG.nodeHeight / 2},
    );
  }

  /** Where a block is drawn. The positions arranged for the wide map are kept, and a column does not use them. */
  private positionOf(positioned: PositionedNode): Position {
    return this.column()
      ? {x: positioned.x, y: positioned.y}
      : effectivePosition(positioned, this.nodePositions(), this.dragPositions, this.rowShift(positioned));
  }

  private showSpeed(): boolean {
    return this.loadStore.settings().showSpeed;
  }

  private showLoad(): boolean {
    return this.loadStore.settings().showLoad;
  }

  private nodeShowsLoad(node: MwsNode): boolean {
    return node.isOnline && this.showLoad();
  }

  /** The load lines the map settings ask for, whatever the node shows: every block has the same height. */
  private loadSlots(): number {
    const {showLoad, bandMode} = this.loadStore.settings();

    return !showLoad ? 0 : bandMode === 'each' ? 2 : 1;
  }

  private bodyHeight(): number {
    return nodeBodyHeight(this.loadSlots(), this.textScale);
  }

  private rowShift(positioned: PositionedNode): number {
    return this.layout?.rowShifts.get(positioned.rowY) ?? 0;
  }

  private rowShiftForNode(id: string): number {
    const positioned = this.layout?.nodes.find((entry) => entry.node.id === id);

    return positioned === undefined ? 0 : this.rowShift(positioned);
  }

  private layoutConfig(): GraphLayoutConfig {
    return layoutConfigFor(this.textScale);
  }

  private sourceOffset(): number {
    return this.bodyHeight() - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2;
  }

  /** The bands that get a line of their own, or null when the map shows the busier band only. */
  private shownBands(node: MwsNode, load: NodeLoadResult): NodeLoadBand[] | null {
    if (this.loadStore.settings().bandMode === 'higher') {
      return null;
    }

    const bands = this.loadBands(node, load);

    return bands.length === 0 ? null : bands;
  }

  private loadLines(node: MwsNode): LoadLine[] {
    if (!this.nodeShowsLoad(node)) {
      return [];
    }

    const load = this.loads.forNode(node.id);
    const bands = this.shownBands(node, load);

    return bands === null
      ? [loadLine(this.translator, busierBand(load), load.worst)]
      : bands.map(({band, result}) => loadLine(this.translator, band, result));
  }

  /** The load lines of the spoken name of a block, in the wording the map used before it wrote the band in front. */
  private spokenLoadLines(node: MwsNode): string[] {
    if (!this.nodeShowsLoad(node)) {
      return [];
    }

    const load = this.loads.forNode(node.id);
    const bands = this.shownBands(node, load);

    return bands === null
      ? [higherLoadLine(this.translator, load)]
      : bands.map(({band, result}) => bandLoadLine(this.translator, band, result));
  }

  private loadBands(node: MwsNode, load: NodeLoadResult): NodeLoadBand[] {
    const bands = new Set(node.wirelessBands);
    const twoFourDeclared = node.dualBand || bands.has('2.4') || bands.has('0');
    const fiveDeclared = node.dualBand || bands.has('5') || bands.has('1');
    const declared: NodeLoadBand[] = [];

    if (twoFourDeclared) {
      declared.push({band: 'wifi24', result: load.wifi24});
    }

    if (fiveDeclared) {
      declared.push({band: 'wifi5', result: load.wifi5});
    }

    if (declared.length > 0) {
      return declared;
    }

    const inferred: NodeLoadBand[] = [];
    const has24 = load.wifi24.kind !== 'no-data' || (node.liveTelemetry?.wifi24.values.length ?? 0) > 0;
    const has5 = load.wifi5.kind !== 'no-data' || (node.liveTelemetry?.wifi5.values.length ?? 0) > 0;

    if (has24) {
      inferred.push({band: 'wifi24', result: load.wifi24});
    }

    if (has5) {
      inferred.push({band: 'wifi5', result: load.wifi5});
    }

    return inferred;
  }

  private renderNodes(
    group: d3.Selection<SVGGElement, unknown, null, undefined>,
    nodes: PositionedNode[],
  ): void {
    const {nodeWidth, nodeHeight} = this.layoutConfig();
    const selected = this.selectionState();
    const nodeGroups = group.selectAll<SVGGElement, PositionedNode>('g.node')
      .data(nodes, (positioned) => positioned.node.id)
      .join((enter) => {
        const nodeGroup = enter.append('g');

        nodeGroup.append('title').attr('class', 'node-name-title');
        nodeGroup.append('rect').attr('class', 'selection-ring');
        nodeGroup.append('rect').attr('class', 'node-body');
        nodeGroup.append('rect').attr('class', 'focus-ring');
        nodeGroup.append('text').attr('class', 'controller-badge mndw-badge mndw-badge--plain');
        nodeGroup.append('text').attr('class', 'name');
        nodeGroup.append('text').attr('class', 'client-count status-line');
        nodeGroup.append('g').attr('class', 'load-lines');
        nodeGroup.append('g').attr('class', 'node-icons');

        return nodeGroup;
      })
      .attr('class', (positioned) => nodeClass(positioned.node, selected, this.isLoadHighlighted(positioned.node)))
      .attr('data-node-id', (positioned) => positioned.node.id)
      .attr(
        'transform',
        (positioned) => {
          const position = this.positionOf(positioned);

          return `translate(${position.x},${position.y})`;
        },
      )
      .attr('role', 'button')
      .attr('tabindex', 0)
      .attr('aria-label', (positioned) => this.nodeLabel(positioned.node))
      .on(
        'pointerenter',
        (_event: PointerEvent, positioned: PositionedNode) => {
          this.onPointerEnter(positioned.node.id);
        },
      )
      .on(
        'pointerleave',
        (_event: PointerEvent, positioned: PositionedNode) => {
          this.onPointerLeave(positioned.node.id);
        },
      )
      .on(
        'focusin',
        (event: FocusEvent, positioned: PositionedNode) => {
          this.onFocusIn(positioned.node.id);

          // A tap moves focus to a block too; the map must not move under the finger before the click lands.
          if ((event.currentTarget as Element).matches(':focus-visible')) {
            this.revealNode(positioned.node.id);
          }
        },
      )
      .on(
        'focusout',
        (_event: FocusEvent, positioned: PositionedNode) => {
          this.onFocusOut(positioned.node.id);
        },
      )
      .on(
        'keydown',
        (event: KeyboardEvent, positioned) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            this.selectNode(positioned.node.id);
          }
        },
      );

    if (this.editMode()) {
      nodeGroups.on('click', null);
    } else {
      nodeGroups.on(
        'click',
        (_event: MouseEvent, positioned: PositionedNode) => {
          this.selectNode(positioned.node.id);
        },
      );
    }

    nodeGroups.select('rect.selection-ring')
      .attr('x', -(nodeWidth / 2 + 5))
      .attr('y', -(nodeHeight / 2 + 5))
      .attr('width', nodeWidth + 10)
      .attr('height', this.bodyHeight() + 10)
      .attr('rx', 11)
      .style('display', (positioned) => positioned.node.id === selected.selected?.id ? null : 'none');

    nodeGroups.select('rect.node-body')
      .attr('x', -nodeWidth / 2)
      .attr('y', -nodeHeight / 2)
      .attr('width', nodeWidth)
      .attr('height', this.bodyHeight())
      .attr('rx', 6);

    nodeGroups.select('rect.focus-ring')
      .attr('x', -(nodeWidth / 2 + 5))
      .attr('y', -(nodeHeight / 2 + 5))
      .attr('width', nodeWidth + 10)
      .attr('height', this.bodyHeight() + 10)
      .attr('rx', 11);

    nodeGroups.select('title.node-name-title')
      .text((positioned) => this.nodeTitle(positioned.node));

    nodeGroups.select('text.controller-badge')
      .attr('text-anchor', 'middle')
      .attr('y', -(nodeHeight / 2) - 6)
      .text((positioned) => positioned.node.isController ? `(${this.t('graph.controller')})` : '');

    const textStart = -nodeWidth / 2 + NODE_TEXT_INSET;
    const scale = this.textScale;

    nodeGroups.selectAll<SVGTextElement, PositionedNode>('text.name, text.status-line')
      .attr('text-anchor', 'start')
      .attr('x', textStart);

    nodeGroups.select<SVGTextElement>('text.name').attr('y', NODE_CARD_TOP + nodeNameY(scale));
    nodeGroups.select<SVGTextElement>('text.status-line').attr('y', NODE_CARD_TOP + nodeLineY(0, scale));

    nodeGroups.each((positioned, index, elements) => {
      const node = elements[index];

      if (node === undefined) {
        return;
      }

      d3.select(node)
        .select<SVGGElement>('g.load-lines')
        .selectAll<SVGTextElement, LoadLine>('text.load-line')
        .data(this.loadLines(positioned.node))
        .join('text')
        .attr('class', 'load-line')
        .attr('text-anchor', 'start')
        .attr('x', textStart)
        .attr('y', (_line, lineIndex) => NODE_CARD_TOP + nodeLineY(lineIndex + 1, scale))
        .text((line) => line.text);
    });

    const icons = nodeGroups.select('g.node-icons')
      .selectAll<SVGSVGElement, NodeIcon>('svg.node-icon')
      .data((positioned) => this.nodeIcons(positioned.node))
      .join((enter) => {
        const icon = enter.append('svg');

        icon.append('title');
        icon.append('use');

        return icon;
      })
      .attr('class', 'node-icon')
      .attr('viewBox', '0 0 24 24')
      .attr('x', (_icon, index) => nodeIconBox(index, nodeWidth, scale).x)
      .attr('y', (_icon, index) => NODE_CARD_TOP + nodeIconBox(index, nodeWidth, scale).y)
      .attr('width', nodeIconBox(0, nodeWidth, scale).size)
      .attr('height', nodeIconBox(0, nodeWidth, scale).size)
      .attr('focusable', 'false')
      .attr('aria-hidden', 'true')
      .attr('data-icon', (icon) => icon.name)
      .style('color', (icon) => icon.color)
      .style('stroke', 'currentColor');

    icons.select('title').text((icon) => icon.label);
    icons.select('use')
      .attr('width', 24)
      .attr('height', 24)
      .attr(
        'href',
        (icon) => {
          const href = mndwIconHref(icon.name);

          return href === '' ? null : href;
        },
      );

    this.fitNodeText();
    this.applyDragBehavior(nodeGroups);
  }

  private fitNodeText(): void {
    const group = this.zoomGroup;

    if (group === null) {
      return;
    }

    const {nodeWidth} = this.layoutConfig();
    const scale = this.textScale;
    const textWidth = nodeWidth - NODE_TEXT_INSET * 2;
    let pending = false;

    group.selectAll<SVGGElement, PositionedNode>('g.node')
      .each((positioned, index, elements) => {
        const node = elements[index];

        if (node === undefined) {
          return;
        }

        const iconCount = this.nodeIcons(positioned.node).length;
        const name = node.querySelector<SVGTextElement>('text.name');
        const status = node.querySelector<SVGTextElement>('text.status-line');

        if (name !== null) {
          const fit = truncateSvgText(
            name,
            positioned.node.name,
            textWidth - nodeIconsWidth(iconCount, 0, scale),
            NAME_AVERAGE_GLYPH_WIDTH * scale,
          );

          name.textContent = fit.text;
          pending ||= fit.pending;
        }

        if (status !== null) {
          const value = positioned.node.isOnline
            ? this.t('status.clients', {count: positioned.node.clients.length})
            : this.t('graph.offline');
          const fit = truncateSvgText(
            status,
            value,
            textWidth - nodeIconsWidth(iconCount, 1, scale),
            DETAIL_AVERAGE_GLYPH_WIDTH * scale,
          );

          status.textContent = fit.text;
          pending ||= fit.pending;
        }

        node.querySelectorAll<SVGTextElement>('text.load-line').forEach((load) => {
          const line = d3.select<SVGTextElement, LoadLine>(load).datum();
          const fit = fitSvgTextChoice(load, [line.text, line.short], textWidth, LOAD_AVERAGE_GLYPH_WIDTH * scale);

          load.textContent = fit.text;
          pending ||= fit.pending;
        });
      });

    this.pendingNodeTextFit = pending;

    if (pending) {
      this.scheduleTextFitRetry();
    } else {
      this.cancelTextFitRetry();

      this.textFitRetryCount = 0;
    }
  }

  private refitPendingNodeText(): void {
    if (!this.pendingNodeTextFit || this.destroyed) {
      return;
    }

    this.fitNodeText();
  }

  private scheduleTextFitRetry(): void {
    if (
      this.destroyed
      || !this.pendingNodeTextFit
      || this.textFitFrame !== null
      || this.textFitRetryCount >= MAX_TEXT_FIT_RETRIES
      || typeof requestAnimationFrame !== 'function'
    ) {
      return;
    }

    this.textFitFrame = requestAnimationFrame(() => {
      this.textFitFrame = null;

      if (!this.pendingNodeTextFit || this.destroyed) {
        return;
      }

      this.textFitRetryCount += 1;

      this.fitNodeText();
    });
  }

  private cancelTextFitRetry(): void {
    if (this.textFitFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.textFitFrame);
    }

    this.textFitFrame = null;
  }

  private applyDragBehavior(nodeGroups: d3.Selection<SVGGElement, PositionedNode, SVGGElement, unknown>): void {
    if (!this.editMode() || this.zoomGroup === null) {
      nodeGroups.on('.drag', null);

      return;
    }

    const drag = d3.drag<SVGGElement, PositionedNode>()
      .on('start', (event, positioned) => this.onDragStart(event, positioned))
      .on('drag', (event, positioned) => this.onDrag(event, positioned))
      .on('end', (event, positioned) => this.onDragEnd(event, positioned));

    nodeGroups.call(drag);
  }

  private onDragStart(event: d3.D3DragEvent<SVGGElement, PositionedNode, unknown>, positioned: PositionedNode): void {
    event.sourceEvent.stopPropagation();

    const group = this.zoomGroup;

    if (group === null) {
      return;
    }

    const source = this.screenPoint(event.sourceEvent);
    const position = effectivePosition(positioned, this.nodePositions(), this.dragPositions, this.rowShift(positioned));
    const pointer = d3.pointer(event.sourceEvent, group.node());

    this.dragState = {
      id: positioned.node.id,
      origin: {...position},
      pointerOrigin: {x: pointer[0], y: pointer[1]},
      screenOrigin: source,
      rowShift: this.rowShift(positioned),
      moved: false,
    };
  }

  private onDrag(event: d3.D3DragEvent<SVGGElement, PositionedNode, unknown>, positioned: PositionedNode): void {
    const state = this.dragState;
    const group = this.zoomGroup;

    if (state === null || group === null || state.id !== positioned.node.id) {
      return;
    }

    const pointer = d3.pointer(event.sourceEvent, group.node());
    const next = dragPosition(state.origin, {x: pointer[0], y: pointer[1]}, state.pointerOrigin);
    const source = this.screenPoint(event.sourceEvent);

    state.moved = state.moved || !isClickWithinSlop(state.screenOrigin, source, CLICK_SLOP);

    this.dragPositions.set(state.id, next);
    this.updateDraggedNode(positioned.node.id, next);
    this.updateIncidentEdges(positioned.node.id);
  }

  private onDragEnd(event: d3.D3DragEvent<SVGGElement, PositionedNode, unknown>, positioned: PositionedNode): void {
    const state = this.dragState;

    if (state?.id !== positioned.node.id) {
      return;
    }

    const source = this.screenPoint(event.sourceEvent);
    const isClick = isClickWithinSlop(state.screenOrigin, source, CLICK_SLOP);
    const next = this.dragPositions.get(state.id);

    this.dragState = null;

    if (isClick || next === undefined) {
      this.dragPositions.delete(state.id);
      this.selectNode(state.id);
    } else {
      this.nodePositionChanged.emit({id: state.id, x: next.x, y: next.y - state.rowShift});
    }

    if (this.skippedChangeDuringDrag) {
      this.skippedChangeDuringDrag = false;

      this.reconcileDragPositions();
      this.render();
    }
  }

  private updateDraggedNode(id: string, position: Position): void {
    this.zoomGroup?.selectAll<SVGGElement, PositionedNode>('g.node')
      .filter((node) => node.node.id === id)
      .attr('transform', `translate(${position.x},${position.y})`);
  }

  private screenPoint(sourceEvent: Event): Position {
    const mouseEvent = sourceEvent as MouseEvent;

    if (typeof mouseEvent.clientX === 'number') {
      return {x: mouseEvent.clientX, y: mouseEvent.clientY};
    }

    const touchEvent = sourceEvent as TouchEvent;
    const touch = touchEvent.changedTouches[0] ?? touchEvent.touches[0];

    return {x: touch?.clientX ?? 0, y: touch?.clientY ?? 0};
  }

  private updateIncidentEdges(id: string): void {
    if (this.layout === null || this.zoomGroup === null) {
      return;
    }

    this.zoomGroup.selectAll<SVGPathElement, PositionedEdge>('path.edge')
      .filter((edge) => edge.source.node.id === id || edge.target.node.id === id)
      .attr('d', (edge) => this.edgeGeometry(edge));

    this.zoomGroup.selectAll<SVGTextElement, PositionedEdge>('text.edge-label')
      .filter((edge) => edge.target.node.id === id)
      .attr(
        'x',
        (edge) =>
          edgeLabelPosition(
            effectivePosition(edge.target, this.nodePositions(), this.dragPositions, this.rowShift(edge.target)),
            this.layoutConfig().nodeWidth,
          ).x,
      )
      .attr(
        'y',
        (edge) =>
          edgeLabelPosition(
            effectivePosition(edge.target, this.nodePositions(), this.dragPositions, this.rowShift(edge.target)),
            this.layoutConfig().nodeWidth,
          ).y,
      );
  }

  private reconcileDragPositions(): void {
    for (const [id, position] of this.dragPositions) {
      const manualPosition = this.nodePositions().get(id);

      if (manualPosition?.x === position.x && manualPosition.y + this.rowShiftForNode(id) === position.y) {
        this.dragPositions.delete(id);
      }
    }
  }

  private selectNode(id: string): void {
    this.clearHoverState();
    this.nodeSelected.emit(id);
  }

  private onPointerEnter(id: string): void {
    if (this.editMode()) {
      return;
    }

    this.pointerNodeId = id;
    this.activeSource = 'pointer';

    this.applySelectionVisuals();
  }

  private onPointerLeave(id: string): void {
    if (this.editMode() || this.pointerNodeId !== id) {
      return;
    }

    this.pointerNodeId = null;

    if (this.activeSource === 'pointer') {
      this.activeSource = this.focusNodeId === null ? null : 'focus';
    }

    this.applySelectionVisuals();
  }

  private onFocusIn(id: string): void {
    if (this.editMode()) {
      return;
    }

    this.focusNodeId = id;
    this.activeSource = 'focus';

    this.applySelectionVisuals();
  }

  private onFocusOut(id: string): void {
    if (this.editMode() || this.focusNodeId !== id) {
      return;
    }

    this.focusNodeId = null;

    if (this.activeSource === 'focus') {
      this.activeSource = this.pointerNodeId === null ? null : 'pointer';
    }

    this.applySelectionVisuals();
  }

  private clearHoverState(): void {
    this.pointerNodeId = null;
    this.focusNodeId = null;
    this.activeSource = null;
  }

  private applySelectionVisuals(): void {
    const group = this.zoomGroup;

    if (group === null) {
      return;
    }

    const selection = this.selectionState();
    const {nodeWidth, nodeHeight} = this.layoutConfig();
    const thresholds = this.thresholdsStore.thresholds();

    group.selectAll<SVGGElement, PositionedNode>('g.node')
      .attr('class', (positioned) => nodeClass(positioned.node, selection, this.isLoadHighlighted(positioned.node)))
      .select('rect.selection-ring')
      .attr('x', -(nodeWidth / 2 + 5))
      .attr('y', -(nodeHeight / 2 + 5))
      .attr('width', nodeWidth + 10)
      .attr('height', this.bodyHeight() + 10)
      .attr('rx', 11)
      .style('display', (positioned) => positioned.node.id === selection.selected?.id ? null : 'none');

    group.selectAll<SVGPathElement, PositionedEdge>('path.edge')
      .attr(
        'class',
        (edge) => {
          const pathClass = pathSelectionClass(edge, selection);

          return ['edge', edgeType(edge.target.node), linkQuality(edge.target.node, thresholds), pathClass]
            .filter((value) => value !== '')
            .join(' ');
        },
      );
  }

  private selectionState(): GraphSelectionState {
    this.sweepHoverState();

    const hoveredNodeId = this.effectiveHoveredNodeId();
    const selectedId = hoveredNodeId ?? this.selectedNodeId();

    if (selectedId === null) {
      return {selected: null, path: new Set(), reachedController: false};
    }

    const selected = findNodeById(this.roots(), selectedId);

    if (selected === null) {
      return {selected: null, path: new Set(), reachedController: false};
    }

    const path = new Set<string>();
    let reachedController = false;
    let current: MwsNode | null = selected;

    while (current !== null) {
      path.add(current.id);

      reachedController = reachedController || current.isController;
      current = current.parent?.node ?? null;
    }

    return {selected, path, reachedController};
  }

  private sweepHoverState(): void {
    if (this.pointerNodeId !== null && findNodeById(this.roots(), this.pointerNodeId) === null) {
      this.pointerNodeId = null;
    }

    if (this.focusNodeId !== null && findNodeById(this.roots(), this.focusNodeId) === null) {
      this.focusNodeId = null;
    }

    if (this.activeSource === 'pointer' && this.pointerNodeId === null) {
      this.activeSource = this.focusNodeId === null ? null : 'focus';
    } else if (this.activeSource === 'focus' && this.focusNodeId === null) {
      this.activeSource = this.pointerNodeId === null ? null : 'pointer';
    } else if (this.activeSource === null) {
      this.activeSource = this.pointerNodeId === null
        ? this.focusNodeId === null ? null : 'focus'
        : 'pointer';
    }
  }

  private effectiveHoveredNodeId(): string | null {
    return this.activeSource === 'pointer'
      ? this.pointerNodeId
      : this.activeSource === 'focus'
      ? this.focusNodeId
      : null;
  }

  private isLoadHighlighted(node: MwsNode): boolean {
    return this.nodeShowsLoad(node) && this.loads.forNode(node.id).highlighted;
  }

  private nodeTitle(node: MwsNode): string {
    if (!this.nodeShowsLoad(node)) {
      return node.name;
    }

    const {intervalMinutes, threshold} = this.loadStore.settings();

    return `${node.name} · ${this.t('graph.load-tooltip', {minutes: intervalMinutes, threshold})}`;
  }

  private nodeLabel(node: MwsNode): string {
    const labels = getNodeStatusLabels(node, (key, values) => this.t(key, values));
    const showLoad = this.nodeShowsLoad(node);
    const load = showLoad ? this.loads.forNode(node.id) : null;
    const loadText = showLoad
      ? [this.t('graph.load-heading'), ...this.spokenLoadLines(node)].join(', ')
      : '';
    const parts = [
      node.name,
      node.model ?? '',
      node.isController ? this.t('graph.controller') : this.t('graph.extender'),
      labels.online,
      this.hasTelemetryMarker(node) ? labels.telemetry : '',
      this.hasRemoteControlMarker(node) ? labels.remoteControl : '',
      hasUpdate(node) ? this.t('nodes.update-available') : '',
      this.hasAlerts(node) ? this.t('nodes.alerts-mark') : '',
      labels.clients,
      loadText,
      load?.highlighted === true ? this.t('graph.load-high') : '',
    ];

    return parts.filter((part) => part !== '').join(', ');
  }

  private hasAlerts(node: MwsNode): boolean {
    return (this.alerts().get(node.id)?.length ?? 0) > 0;
  }

  private hasTelemetryMarker(node: MwsNode): boolean {
    const state = node.mwsdStatus?.state;

    // A node that is rebooting or connecting has no telemetry for that reason, and its own marker says so.
    return this.extraFeaturesAvailability() === 'active' && !node.isController && node.isOnline
      && node.connectionState === undefined && (state === 'stale' || state === 'offline');
  }

  private hasRemoteControlMarker(node: MwsNode): boolean {
    if (node.isController) {
      return false;
    }

    // A state is only derived while extra features are active (mock mode sets it directly, with them off), and a
    // rebooting extender is usually offline for the controller, so the marker needs no further check.
    if (node.connectionState !== undefined) {
      return true;
    }

    return this.extraFeaturesAvailability() === 'active' && node.isOnline && node.persistentSession === false;
  }

  private nodeIcons(node: MwsNode): NodeIcon[] {
    const icons: NodeIcon[] = [];

    if (node.isOnline && hasUpdate(node)) {
      icons.push({
        name: 'circle-arrow-up',
        label: this.t('nodes.update-available'),
        color: 'var(--mndw-info)',
      });
    }

    if (this.hasAlerts(node)) {
      icons.push({
        name: 'circle-alert',
        label: this.t('nodes.alerts-mark'),
        color: 'var(--mndw-warning)',
      });
    }

    if (this.hasTelemetryMarker(node)) {
      const labels = getNodeStatusLabels(node, (key, values) => this.t(key, values));

      icons.push({
        name: 'activity',
        label: labels.telemetry,
        color: node.mwsdStatus?.state === 'offline' ? 'var(--mndw-danger)' : 'var(--mndw-warning)',
      });
    }

    if (this.hasRemoteControlMarker(node)) {
      const labels = getNodeStatusLabels(node, (key, values) => this.t(key, values));

      icons.push(
        node.connectionState === undefined
          ? {name: 'unlink', label: labels.remoteControl, color: 'var(--mndw-warning)'}
          : {name: 'refresh-cw', label: labels.remoteControl, color: 'var(--mndw-info)'},
      );
    }

    return icons;
  }

  private refreshNodeIconHrefs(): void {
    this.zoomGroup?.selectAll<SVGSVGElement, NodeIcon>('svg.node-icon')
      .select('use')
      .attr(
        'href',
        (icon) => {
          const href = mndwIconHref(icon.name);

          return href === '' ? null : href;
        },
      );
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  private fitToContent(animate: boolean): void {
    if (this.svg === null || this.zoom === null || this.layout === null || this.layout.nodes.length === 0) {
      return;
    }

    const viewport = this.viewport();

    if (viewport.width <= 0 || viewport.height <= 0) {
      this.pendingFit = true;

      return;
    }

    if (this.column()) {
      this.measureColumnRoom();

      this.moveTo(this.columnStart(viewport.width), animate);

      this.columnWidth = viewport.width;

      return;
    }

    const {nodeWidth, nodeHeight} = this.layoutConfig();
    const positions = this.layout.nodes.map((positioned) => {
      return {
        node: positioned.node,
        position: effectivePosition(positioned, this.nodePositions(), this.dragPositions, this.rowShift(positioned)),
      };
    });
    const minX = Math.min(...positions.map(({position}) => position.x)) - nodeWidth / 2 - FIT_PADDING;
    const maxX = Math.max(...positions.map(({position}) => position.x)) + nodeWidth / 2 + FIT_PADDING;
    const minY = Math.min(...positions.map(({position}) => position.y)) - nodeHeight / 2 - FIT_PADDING;
    const maxY = Math.max(...positions.map(({position}) => position.y - nodeHeight / 2 + this.bodyHeight()))
      + FIT_PADDING;
    const boxWidth = maxX - minX;
    const boxHeight = maxY - minY;
    const scale = Math.min(1, Math.max(0.1, Math.min(viewport.width / boxWidth, viewport.height / boxHeight)));
    const transform = d3.zoomIdentity
      .translate(viewport.width / 2 - scale * ((minX + maxX) / 2), viewport.height / 2 - scale * ((minY + maxY) / 2))
      .scale(scale);

    this.moveTo(transform, animate);
  }

  private moveTo(transform: d3.ZoomTransform, animate: boolean): void {
    if (this.svg === null || this.zoom === null) {
      return;
    }

    this.pendingFit = false;

    const zoom = this.zoom;

    if (animate) {
      this.svg.transition().duration(200)
        .call((selection) => zoom.transform(selection, transform));
    } else {
      this.svg.call((selection) => zoom.transform(selection, transform));
    }
  }

  /** The controller at the top left at scale 1; a chain too deep for the width is scaled down to fit it. */
  private columnStart(width: number): d3.ZoomTransform {
    const layoutWidth = this.layout?.width ?? this.layoutConfig().nodeWidth;
    const scale = Math.max(0.1, Math.min(1, (width - COLUMN_MARGIN * 2) / layoutWidth));

    return d3.zoomIdentity.translate(COLUMN_MARGIN, this.columnTop(scale)).scale(scale);
  }

  /** Where the first block starts: under the "Settings" button when the button would be over it. */
  private columnTop(scale: number): number {
    const blockRight = COLUMN_MARGIN + this.layoutConfig().nodeWidth * scale;
    const labelRoom = COLUMN_TOP_MIN * this.textScale;

    return this.columnRoom.settingsLeft <= blockRight ? this.columnRoom.settingsBottom + labelRoom : labelRoom;
  }

  /**
   * Up and down only while the column is taller than the map, sideways only when it is wider (zoomed in): the map
   * never shows more empty space than the start does. The room under the last block lets it clear the zoom buttons.
   */
  private constrainColumn(transform: d3.ZoomTransform): d3.ZoomTransform {
    const {layout} = this;
    const {width, height} = this.viewport();

    if (layout === null || width <= 0 || height <= 0) {
      return transform;
    }

    const x = clampOffset(transform.x, COLUMN_MARGIN, width - layout.width * transform.k - COLUMN_MARGIN);
    const y = clampOffset(
      transform.y,
      this.columnTop(transform.k),
      height - layout.height * transform.k - this.columnRoom.bottom,
    );

    return x === transform.x && y === transform.y ? transform : d3.zoomIdentity.translate(x, y).scale(transform.k);
  }

  /**
   * The buttons around the column get their size after it is first placed (they are upgraded, the language changes),
   * and the map gets another height. A view nobody has moved since it was put at the start follows the start, also
   * while "Fit" is still moving it there; any other stays where it is, inside its limits.
   */
  private followRoom(): void {
    this.measureColumnRoom();

    if (this.userAdjusted) {
      this.holdInsideColumn();
    } else {
      this.fitToContent(false);
    }
  }

  private holdInsideColumn(): void {
    const svgElement = this.svgRef?.nativeElement;
    const zoom = this.zoom;

    if (svgElement === undefined || this.svg === null || zoom === null) {
      return;
    }

    const current = d3.zoomTransform(svgElement);
    const held = this.constrainColumn(current);

    if (held !== current) {
      this.svg.call((selection) => zoom.transform(selection, held));
    }
  }

  /** Move the map, if it has to, so the block with the keyboard focus is whole in view and clear of the buttons. */
  private revealNode(id: string): void {
    const svgElement = this.svgRef?.nativeElement;
    const zoom = this.zoom;
    const {layout} = this;
    const positioned = layout?.nodes.find((entry) => entry.node.id === id);

    if (
      !this.column() || svgElement === undefined || this.svg === null || zoom === null || layout === null
      || positioned === undefined
    ) {
      return;
    }

    const {nodeWidth, nodeHeight} = this.layoutConfig();
    const current = d3.zoomTransform(svgElement);
    const viewport = this.viewport();
    const left = current.applyX(positioned.x - nodeWidth / 2);
    const top = current.applyY(positioned.y - nodeHeight / 2);
    const clearTop = this.columnRoom.settingsLeft <= current.applyX(layout.width)
      ? this.columnRoom.settingsBottom + COLUMN_CONTROL_GAP
      : 0;
    const dx = shiftInto(left, left + nodeWidth * current.k, 0, viewport.width);
    const dy = shiftInto(
      top,
      top + this.bodyHeight() * current.k,
      clearTop,
      viewport.height - this.columnRoom.bottom,
    );

    if (dx !== 0 || dy !== 0) {
      this.userAdjusted = true;

      this.svg.call((selection) => zoom.translateBy(selection, dx / current.k, dy / current.k));
    }
  }

  private measureColumnRoom(): void {
    const host = this.svgRef?.nativeElement.parentElement;
    const map = host?.getBoundingClientRect();
    const settings = this.settingsButtonRef?.nativeElement.getBoundingClientRect();
    const controls = host?.querySelector('.graph-view-controls')?.getBoundingClientRect();

    if (map === undefined || settings === undefined || controls === undefined) {
      return;
    }

    this.columnRoom = {
      settingsLeft: settings.left - map.left,
      settingsBottom: settings.bottom - map.top,
      bottom: controls.height === 0 ? COLUMN_BOTTOM_MIN : map.bottom - controls.top + COLUMN_CONTROL_GAP,
    };
  }

  private viewport(): {width: number; height: number} {
    const svgElement = this.svgRef?.nativeElement;
    const host = svgElement?.parentElement ?? svgElement;

    return this.geometry(host ?? null, svgElement);
  }

  private geometry(host: Element | null, svgElement: SVGSVGElement | undefined): {width: number; height: number} {
    return {
      width: host?.clientWidth || svgElement?.clientWidth || 0,
      height: host?.clientHeight || svgElement?.clientHeight || 0,
    };
  }
}
