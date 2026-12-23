import {DragPreview} from './drag-preview.js';

/** A rectangle in viewport coordinates, as `getBoundingClientRect()` gives it. */
export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface DragGroupGeometry {
  /** The header row and everything under it. */
  block: Rect;
  children: DragEntry[];
  /** Where the rows of the group start. A pointer to the left of it, below the header, means "next to the group". */
  childrenLeft: number;
  /** The top of the first row of the group, or of its "no items" note. */
  childrenTop: number;
}

/** One row of the list as it is drawn: the row itself, and for a group also what is inside it. */
export interface DragEntry {
  id: string;
  rect: Rect;
  group?: DragGroupGeometry;
}

export interface DropLine {
  top: number;
  left: number;
  right: number;
}

export interface DropTarget {
  /** The group the row would go into; `null` is the top level. */
  parentId: string | null;
  /** The place among the visible rows of that container, counted without the dragged row (what `moveToIndex` takes). */
  index: number;
  line: DropLine;
}

export interface Point {
  clientX: number;
  clientY: number;
}

const middle = (rect: Rect): number => (rect.top + rect.bottom) / 2;

const blockOf = (entry: DragEntry): Rect => entry.group?.block ?? entry.rect;

/**
 * The line between row `slot - 1` and row `slot` of a list that is `entries` long; the list is not empty. Under the last
 * row there is no next row to take the middle against, so the line goes half a `gap` below it: in the middle of the
 * space the list leaves under its rows, not on the last row's bottom border.
 */
const lineAt = (entries: readonly DragEntry[], slot: number, gap: number): DropLine => {
  const before = entries[slot - 1];
  const after = entries[slot];
  const first = entries[0];
  let top = blockOf(first).top;

  if (before !== undefined && after !== undefined) {
    top = (blockOf(before).bottom + blockOf(after).top) / 2;
  } else if (before !== undefined) {
    top = blockOf(before).bottom + gap / 2;
  }

  return {top, left: first.rect.left, right: first.rect.right};
};

/** The first row whose middle is below the pointer: the dragged row goes before it; none means at the end. */
const slotAt = (entries: readonly DragEntry[], y: number): number => {
  const slot = entries.findIndex((entry) => y < middle(blockOf(entry)));

  return slot === -1 ? entries.length : slot;
};

/** Slots count the dragged row too while it is in the list; the move does not. */
const withoutDragged = (entries: readonly DragEntry[], slot: number, draggedId: string): number => {
  const own = entries.findIndex((entry) => entry.id === draggedId);

  return own !== -1 && own < slot ? slot - 1 : slot;
};

const inContainer = (
  parentId: string | null,
  entries: readonly DragEntry[],
  slot: number,
  draggedId: string,
  gap: number,
): DropTarget => {
  // An empty container has no row to draw the line against; the caller sets it.
  const line = entries.length === 0 ? {top: 0, left: 0, right: 0} : lineAt(entries, slot, gap);

  return {parentId, index: withoutDragged(entries, slot, draggedId), line};
};

/**
 * Where a row dropped at `point` would go. Items and separators go anywhere; a group only to the top level. Over a
 * group, from its header's lower half down, a row goes into the group at the place the pointer is at; a row that is
 * in that group and is to the left of the group's rows (below the header) goes right after the group, which is how a
 * row leaves a group at its end. `gap` is the space the lists leave between their rows (px): the line after the last row
 * of a group, and the one after the group, are drawn half of it below the group's bottom edge, the first at the rows'
 * left edge and the second at the list's, so the two are told apart by their indent.
 */
export const resolveDrop = (
  point: Point,
  entries: readonly DragEntry[],
  dragged: {id: string; isGroup: boolean},
  gap = 0,
): DropTarget | undefined => {
  if (entries.length === 0) {
    return undefined;
  }

  if (!dragged.isGroup) {
    for (const [position, entry] of entries.entries()) {
      const group = entry.group;

      if (group === undefined || point.clientY < middle(entry.rect) || point.clientY > group.block.bottom) {
        continue;
      }

      // Left of the group's rows, below its header, means "right after the group": the way a row leaves the group it is
      // in. A row from outside has no group to leave, and its handle is to the left of where the rows start, so for it
      // the whole group, empty or not, is the place to drop into.
      const inside = group.children.some((child) => child.id === dragged.id);

      if (point.clientY <= entry.rect.bottom || !inside || point.clientX >= group.childrenLeft) {
        const slot = slotAt(group.children, point.clientY);
        const target = inContainer(entry.id, group.children, slot, dragged.id, gap);

        // The first place of a group is in the gap under its header, clear of the header's bottom border (and of the
        // first row's top border, or the note's dashed one).
        if (slot === 0) {
          target.line = {
            top: (entry.rect.bottom + group.childrenTop) / 2,
            left: group.childrenLeft,
            right: group.children[0]?.rect.right ?? entry.rect.right,
          };
        }

        return target;
      }

      return inContainer(null, entries, position + 1, dragged.id, gap);
    }
  }

  return inContainer(null, entries, slotAt(entries, point.clientY), dragged.id, gap);
};

const MIN_SCROLL_PER_SECOND = 45;
const MAX_SCROLL_PER_SECOND = 840;

/** How near to the top or bottom edge of the scrolled area (px) the pointer must be for the page to scroll. */
export const EDGE_SCROLL_ZONE = 56;

/**
 * Pixels per second to scroll while dragging: negative upward, positive downward, 0 away from the edges. The curve is
 * the dashboard's resize scrolling (slow at the zone's edge, fast at the area's edge); a pointer outside the area
 * scrolls at full speed.
 */
export const edgeScrollSpeed = (pointerY: number, top: number, bottom: number, zone = EDGE_SCROLL_ZONE): number => {
  const upper = pointerY < top + zone;
  const lower = pointerY > bottom - zone;

  if (!upper && !lower) {
    return 0;
  }

  // A scroller shorter than two zones would count a pointer in its middle as at both edges: the nearer one wins.
  const towardTop = upper && (!lower || pointerY - top <= bottom - pointerY);
  const penetration = towardTop ? top + zone - pointerY : pointerY - (bottom - zone);
  const progress = Math.max(0, Math.min(1, penetration / zone));
  const speed = MIN_SCROLL_PER_SECOND + (MAX_SCROLL_PER_SECOND - MIN_SCROLL_PER_SECOND) * progress ** 2;

  return towardTop ? -speed : speed;
};

const rectOf = (element: Element): Rect => {
  const {top, bottom, left, right} = element.getBoundingClientRect();

  return {top, bottom, left, right};
};

const entryOf = (item: HTMLElement): DragEntry | undefined => {
  const id = item.dataset.rowId;

  if (id === undefined) {
    return undefined;
  }

  if (!item.classList.contains('menu-group')) {
    return {id, rect: rectOf(item)};
  }

  const header = item.querySelector('.menu-row--group');
  const childList = item.querySelector(':scope > .menu-children');
  const emptyNote = item.querySelector(':scope > .menu-group__empty');
  const children = [...(childList?.children ?? [])].flatMap((child): DragEntry[] => {
    const entry = child instanceof HTMLElement ? entryOf(child) : undefined;

    return entry === undefined ? [] : [entry];
  });
  const block = rectOf(item);
  const firstRow = rectOf(childList ?? emptyNote ?? item);

  return {
    id,
    rect: header === null ? block : rectOf(header),
    group: {
      block,
      children,
      childrenLeft: firstRow.left,
      childrenTop: firstRow.top,
    },
  };
};

/** The entry of row `id`, at the top level or in a group. */
const findEntry = (entries: readonly DragEntry[], id: string): DragEntry | undefined => {
  return entries.find((entry) => entry.id === id)
    ?? entries.flatMap((entry) => entry.group?.children ?? []).find((entry) => entry.id === id);
};

/** The element a floating copy of row `id` is made from: a leaf row, or the header of a group. */
const previewSource = (list: HTMLElement, id: string): HTMLElement | undefined => {
  const row = [...list.querySelectorAll<HTMLElement>('li[data-row-id]')].find((item) => item.dataset.rowId === id);

  return row?.classList.contains('menu-group') === true
    ? row.querySelector<HTMLElement>('.menu-row--group') ?? undefined
    : row;
};

/** Reads the rows of the editor's list as they are drawn now. */
export const readDragEntries = (list: HTMLElement): DragEntry[] => {
  return [...list.children].flatMap((child): DragEntry[] => {
    const entry = child instanceof HTMLElement ? entryOf(child) : undefined;

    return entry === undefined ? [] : [entry];
  });
};

/** The space between the rows of the editor's list (px); the lists of a group's rows use the same one. */
const readRowGap = (list: HTMLElement): number => {
  const gap = Number.parseFloat(getComputedStyle(list).rowGap);

  return Number.isFinite(gap) ? gap : 0;
};

/** The nearest ancestor that scrolls vertically: the page area the list lives in. */
export const findScrollParent = (element: HTMLElement | undefined): HTMLElement | undefined => {
  for (let node = element?.parentElement ?? null; node !== null; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;

    if (overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay') {
      return node;
    }
  }

  return undefined;
};

export interface ReorderState {
  rowId: string;
  /** `undefined` while the pointer is where no drop is possible (the list is empty). */
  target: DropTarget | undefined;
}

export interface PointerReorderOptions {
  list: () => HTMLElement | undefined;
  /** The element that scrolls under the list, for auto-scroll near its edges. */
  scroller: () => HTMLElement | undefined;
  /** The drag began, moved, or ended (`undefined`). */
  onChange: (state: ReorderState | undefined) => void;
  /** The pointer was released over a place the row can go to. */
  onDrop: (rowId: string, target: DropTarget) => void;
  /** True when movement animations must not run (the floating copy still follows the pointer). */
  reducedMotion?: () => boolean;
  /** Frame scheduling, replaceable in tests. */
  requestFrame?: (callback: (time: number) => void) => number;
  cancelFrame?: (handle: number) => void;
}

interface ActiveDrag {
  rowId: string;
  pointerId: number;
  handle: HTMLElement;
  start: Point;
  point: Point;
  /** False until the pointer moved far enough to tell a drag from a tap. */
  dragging: boolean;
  target: DropTarget | undefined;
  /** The floating copy of the row, from the first move of the drag. */
  preview: DragPreview | undefined;
  frame: number | undefined;
  previousFrameTime: number | undefined;
  fractionalScroll: number;
}

/** A tap or a click with a little jitter must not become a drag. */
const DRAG_THRESHOLD = 4;
const MAX_FRAME_DELTA_MS = 50;

/**
 * Drags one row of the editor's list by its handle with a mouse, a pen or a finger. Nothing is changed while the
 * pointer moves: the drop is reported once, on release, and Escape or a canceled pointer ends the drag with nothing
 * changed. The handle captures the pointer for hit testing and must have `touch-action: none` so a finger on it drags
 * the row and does not scroll the page. The move, release and cancel events are heard on the document, not on the
 * handle: when the menu is drawn again under the drag, the handle may be replaced by a new element, and the browser
 * then sends the rest of the gesture to whatever is under the pointer.
 */
export class PointerReorder {
  private active: ActiveDrag | undefined;

  /** The copy of a row that was dropped or sent back and is still moving into its place. */
  private settling: DragPreview | undefined;

  private readonly requestFrame: (callback: (time: number) => void) => number;

  private readonly cancelFrame: (handle: number) => void;

  constructor(private readonly options: PointerReorderOptions) {
    this.requestFrame = options.requestFrame ?? ((callback) => window.requestAnimationFrame(callback));
    this.cancelFrame = options.cancelFrame ?? ((handle) => window.cancelAnimationFrame(handle));
  }

  /** Call from the handle's `pointerdown`. */
  public start(event: PointerEvent, rowId: string): void {
    if (this.active !== undefined || !event.isPrimary || event.button !== 0) {
      return;
    }

    const handle = event.currentTarget;

    if (!(handle instanceof HTMLElement)) {
      return;
    }

    const point = {clientX: event.clientX, clientY: event.clientY};

    this.settling?.remove();
    this.settling = undefined;
    this.active = {
      rowId,
      pointerId: event.pointerId,
      handle,
      start: point,
      point,
      dragging: false,
      target: undefined,
      preview: undefined,
      frame: undefined,
      previousFrameTime: undefined,
      fractionalScroll: 0,
    };

    handle.setPointerCapture?.(event.pointerId);
    document.addEventListener('pointermove', this.handlePointerMove, true);
    document.addEventListener('pointerup', this.handlePointerUp, true);
    document.addEventListener('pointercancel', this.handlePointerCancel, true);
    document.addEventListener('lostpointercapture', this.handlePointerCancel, true);
    // A long press on a phone opens the context menu, and a mouse drag over text selects it.
    document.addEventListener('contextmenu', this.preventDefault, true);
    document.addEventListener('selectstart', this.preventDefault, true);
    document.addEventListener('keydown', this.handleKeydown, true);
    // A release that happens outside the page (Alt+Tab with the button held) is never heard.
    document.addEventListener('visibilitychange', this.handleHidden);
    window.addEventListener('blur', this.handleBlur);
  }

  /** Ends a drag in progress with nothing changed. */
  public cancel(): void {
    this.finish();
  }

  public destroy(): void {
    this.finish();
    this.settling?.remove();
    this.settling = undefined;
  }

  private readonly preventDefault = (event: Event): void => {
    event.preventDefault();
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    const active = this.active;

    if (active?.pointerId !== event.pointerId) {
      return;
    }

    // The button was released where no event reached the page.
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      this.finish();

      return;
    }

    active.point = {clientX: event.clientX, clientY: event.clientY};

    if (!active.dragging) {
      if (
        Math.hypot(active.point.clientX - active.start.clientX, active.point.clientY - active.start.clientY)
          < DRAG_THRESHOLD
      ) {
        return;
      }

      active.dragging = true;
      this.showPreview(active);
    }

    active.preview?.move(active.point);
    this.refresh();
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    const active = this.active;

    if (active?.pointerId !== event.pointerId) {
      return;
    }

    if (!active.dragging) {
      this.finish();

      return;
    }

    active.point = {clientX: event.clientX, clientY: event.clientY};
    this.refresh();

    const target = this.active?.target;
    const rowId = active.rowId;

    // The state is cleared before the drop changes the list, so no row is drawn as dragged after it moved.
    this.finish(true);

    if (target !== undefined) {
      this.options.onDrop(rowId, target);
    }
  };

  private readonly handlePointerCancel = (event: Event): void => {
    const active = this.active;

    if (active !== undefined && (!(event instanceof PointerEvent) || event.pointerId === active.pointerId)) {
      this.finish();
    }
  };

  private readonly handleKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') {
      return;
    }

    // A press that has not moved far enough is not a drag yet: Escape still ends it, and still reaches the page.
    if (this.active?.dragging === true) {
      event.preventDefault();
      event.stopPropagation();
    }

    this.finish(true);
  };

  private readonly handleHidden = (): void => {
    if (document.hidden) {
      this.finish();
    }
  };

  private readonly handleBlur = (): void => {
    this.finish();
  };

  private showPreview(active: ActiveDrag): void {
    const list = this.options.list();
    const source = list === undefined ? undefined : previewSource(list, active.rowId);

    if (source !== undefined) {
      active.preview = new DragPreview({
        source,
        grab: active.start,
        reducedMotion: this.options.reducedMotion,
      });
    }
  }

  /** The place row `id` is drawn at now (a group's header), for the copy to settle onto. */
  private placeOf(id: string): Rect | undefined {
    const list = this.options.list();

    return list === undefined ? undefined : findEntry(readDragEntries(list), id)?.rect;
  }

  /** Finds the drop place under the pointer, and scrolls if the pointer is near an edge of the scrolled area. */
  private refresh(): void {
    const active = this.active;
    const list = this.options.list();

    if (active === undefined || list === undefined) {
      this.finish();

      return;
    }

    const entries = readDragEntries(list);
    const own = findEntry(entries, active.rowId);

    // The row went away while it was dragged (the menu was replaced or undone).
    if (own === undefined) {
      this.finish();

      return;
    }

    active.target = resolveDrop(
      active.point,
      entries,
      {id: active.rowId, isGroup: own.group !== undefined},
      readRowGap(list),
    );
    this.options.onChange({rowId: active.rowId, target: active.target});
    this.scheduleScroll(active);
  }

  private scrollSpeed(active: ActiveDrag): number {
    const scroller = this.options.scroller();

    if (scroller === undefined) {
      return 0;
    }

    const {top, bottom} = scroller.getBoundingClientRect();

    return edgeScrollSpeed(active.point.clientY, top, bottom);
  }

  private scheduleScroll(active: ActiveDrag): void {
    if (active.frame === undefined && this.scrollSpeed(active) !== 0) {
      active.frame = this.requestFrame((time) => this.runScrollFrame(active, time));
    }
  }

  private runScrollFrame(active: ActiveDrag, time: number): void {
    if (this.active !== active) {
      return;
    }

    active.frame = undefined;

    const scroller = this.options.scroller();
    const speed = this.scrollSpeed(active);

    if (scroller === undefined || speed === 0) {
      active.previousFrameTime = undefined;

      return;
    }

    const elapsed = active.previousFrameTime === undefined
      ? 1000 / 60
      : Math.min(MAX_FRAME_DELTA_MS, Math.max(0, time - active.previousFrameTime));
    const requested = speed * elapsed / 1000 + active.fractionalScroll;
    const before = scroller.scrollTop;
    const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);

    active.previousFrameTime = time;

    // At an end of the scroll range the loop stops; moving the pointer starts it again.
    if ((requested < 0 && before <= 0) || (requested > 0 && before >= limit)) {
      active.fractionalScroll = 0;
      active.previousFrameTime = undefined;

      return;
    }

    scroller.scrollTop = Math.max(0, Math.min(limit, before + requested));
    active.fractionalScroll = requested - (scroller.scrollTop - before);

    // The rows moved under a pointer that did not.
    this.refresh();

    if (this.active === active && active.frame === undefined) {
      active.frame = this.requestFrame((next) => this.runScrollFrame(active, next));
    }
  }

  /**
   * Ends the drag. `settle`: the floating copy moves onto the row's place (after a drop, or back to where the row was)
   * and goes away there; otherwise it is removed at once.
   */
  private finish(settle = false): void {
    const active = this.active;

    if (active === undefined) {
      return;
    }

    this.active = undefined;

    if (active.frame !== undefined) {
      this.cancelFrame(active.frame);
    }

    const {handle} = active;

    document.removeEventListener('pointermove', this.handlePointerMove, true);
    document.removeEventListener('pointerup', this.handlePointerUp, true);
    document.removeEventListener('pointercancel', this.handlePointerCancel, true);
    document.removeEventListener('lostpointercapture', this.handlePointerCancel, true);
    document.removeEventListener('contextmenu', this.preventDefault, true);
    document.removeEventListener('selectstart', this.preventDefault, true);
    document.removeEventListener('keydown', this.handleKeydown, true);
    document.removeEventListener('visibilitychange', this.handleHidden);
    window.removeEventListener('blur', this.handleBlur);

    if (handle.hasPointerCapture?.(active.pointerId) === true) {
      handle.releasePointerCapture(active.pointerId);
    }

    if (settle && active.preview !== undefined) {
      this.settling = active.preview;
      active.preview.settle(() => this.placeOf(active.rowId));
    } else {
      active.preview?.remove();
    }

    if (active.dragging) {
      this.options.onChange(undefined);
    }
  }
}
