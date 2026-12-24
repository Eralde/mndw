import {getMndwUiText} from '../i18n.js';
import {DragLayer} from './drag-layer.js';
import {edgeScrollSpeed, findScrollParent} from './edge-scroll.js';
import {
  type DragEntry,
  type DropTarget,
  findReorderEntry,
  readReorderEntries,
  reorderEntriesFor,
  reorderGap,
  reorderPosition,
  resolveDrop,
} from './drop-geometry.js';
import {ensureReorderStyles} from './reorder-styles.js';
import type {AttachedReorder, Point, Rect, ReorderLabelValues, ReorderMove, ReorderOptions} from './reorder-types.js';

export type {
  AttachedReorder,
  ReorderLabels,
  ReorderLabelValues,
  ReorderMove,
  ReorderOptions,
  ReorderPosition,
  ReorderPreview,
  ReorderPreviewResult,
} from './reorder-types.js';

interface PointerSession {
  rowId: string;
  pointerId: number;
  handle: HTMLElement;
  start: Point;
  point: Point;
  dragging: boolean;
  target: DropTarget | undefined;
  layer: DragLayer | undefined;
  frame: number | undefined;
  previousFrameTime: number | undefined;
  fractionalScroll: number;
  structure: string;
  observer: MutationObserver | undefined;
}

const DRAG_THRESHOLD = 4;
const MAX_FRAME_DELTA_MS = 50;
const ATTACHED = new WeakMap<HTMLElement, ReorderController>();

const rectOf = (element: Element): Rect => {
  const {top, bottom, left, right, width, height} = element.getBoundingClientRect();

  return {top, bottom, left, right, width, height};
};

const rowStructure = (list: HTMLElement): string => {
  const rows = [...list.children].filter((child): child is HTMLElement => {
    return child instanceof HTMLElement && child.hasAttribute('data-mndw-reorder-id');
  });

  const read = (items: readonly HTMLElement[]): unknown[] => {
    return items.map((item) => {
      const container = [...item.querySelectorAll<HTMLElement>('[data-mndw-reorder-container]')]
        .find((candidate) => candidate.closest('[data-mndw-reorder-id]') === item);
      const children = container === undefined
        ? []
        : [...container.children].filter((child): child is HTMLElement => {
          return child instanceof HTMLElement && child.hasAttribute('data-mndw-reorder-id');
        });

      const header = [...item.querySelectorAll<HTMLElement>('[data-mndw-reorder-header]')]
        .some((candidate) => candidate.closest('[data-mndw-reorder-id]') === item);

      return [item.dataset.mndwReorderId, container !== undefined && header, read(children)];
    });
  };

  return JSON.stringify(read(rows));
};

const frame = (): Promise<void> => {
  return new Promise((resolve) => window.requestAnimationFrame(() => resolve()));
};

const format = (
  template: string,
  values: {label?: string; pos?: number; total?: number; group?: string; index?: number},
): string => {
  return template.replace(/\{(label|pos|total|group|index)\}/g, (_match, key: string) => {
    return String(values[key as keyof typeof values] ?? '');
  });
};

const textLabels = (options: ReorderOptions): Required<NonNullable<ReorderOptions['labels']>> => {
  return {
    moved: options.labels?.moved ?? ((values) => format(getMndwUiText('reorder.moved'), values)),
    movedInGroup: options.labels?.movedInGroup
      ?? ((values) => format(getMndwUiText('reorder.movedInGroup'), values)),
    itemFallback: options.labels?.itemFallback ?? ((index) => format(getMndwUiText('reorder.itemFallback'), {index})),
  };
};

const positionValues = (
  entries: readonly DragEntry[],
  id: string,
  position: {parentId: string | null; index: number},
  options: ReorderOptions,
): ReorderLabelValues => {
  const labels = textLabels(options);
  const siblings = reorderEntriesFor(entries, position.parentId);
  const row = findReorderEntry(entries, id)?.element;
  const label = row?.dataset.mndwReorderLabel ?? labels.itemFallback(position.index + 1);
  const group = position.parentId === null
    ? ''
    : entries.find((entry) => entry.id === position.parentId)?.element.dataset.mndwReorderLabel
      ?? labels.itemFallback((entries.findIndex((entry) => entry.id === position.parentId)) + 1);

  return {label, pos: position.index + 1, total: siblings.length, group};
};

const announceMove = (
  entries: readonly DragEntry[],
  id: string,
  position: {parentId: string | null; index: number},
  options: ReorderOptions,
  region: HTMLElement | undefined,
  toggle: {value: boolean},
): void => {
  const values = positionValues(entries, id, position, options);
  const labels = textLabels(options);
  const text = position.parentId === null ? labels.moved(values) : labels.movedInGroup(values);

  if (options.announce !== undefined) {
    options.announce(text, 'moved');

    return;
  }

  if (region !== undefined) {
    toggle.value = !toggle.value;
    region.textContent = toggle.value ? `${text}\u200b` : text;
  }
};

const findHandle = (list: HTMLElement, id: string): HTMLElement | undefined => {
  const row = [...list.querySelectorAll<HTMLElement>('[data-mndw-reorder-id]')]
    .find((candidate) => candidate.dataset.mndwReorderId === id);

  return row === undefined
    ? undefined
    : [...row.querySelectorAll<HTMLElement>('[data-mndw-reorder-handle]')]
      .find((handle) => handle.closest('[data-mndw-reorder-id]') === row);
};

const moveBeforeId = (entries: readonly DragEntry[], id: string, target: DropTarget): string | null => {
  const siblings = reorderEntriesFor(entries, target.parentId).filter((entry) => entry.id !== id);

  return siblings[target.index]?.id ?? null;
};

export const completeReorderMove = async (
  list: HTMLElement,
  options: ReorderOptions,
  move: ReorderMove,
  region?: HTMLElement,
  toggle = {value: false},
  onComplete?: (place: Rect | undefined) => void,
): Promise<void> => {
  let accepted: boolean | void;
  let moveError: unknown;
  let failed = false;

  try {
    accepted = await options.onMove(move);
  } catch (error) {
    accepted = false;
    moveError = error;
    failed = true;
  }

  await frame();

  const entries = readReorderEntries(list);
  const current = reorderPosition(entries, move.id);
  const place = findReorderEntry(entries, move.id)?.rect;
  const handle = findHandle(list, move.id);

  if (handle !== undefined) {
    handle.focus();
  } else {
    list.focus();
  }

  if (
    accepted !== false
    && current !== undefined
    && (current.parentId !== move.from.parentId || current.index !== move.from.index)
  ) {
    announceMove(entries, move.id, current, options, region, toggle);
  }

  onComplete?.(place);

  if (failed) {
    queueMicrotask(() => {
      throw moveError;
    });
  }
};

const nearestDialog = (list: HTMLElement): HTMLElement | undefined => {
  let node: Element | null = list;

  while (node !== null) {
    if (node.matches('dialog, [role="dialog"]')) {
      return node as HTMLElement;
    }

    if (node.parentElement !== null) {
      node = node.parentElement;

      continue;
    }

    const root = node.getRootNode();

    node = root instanceof ShadowRoot ? root.host : null;
  }

  return undefined;
};

const createRegion = (list: HTMLElement): HTMLElement | undefined => {
  const root = list.getRootNode();
  const region = document.createElement('div');

  region.className = 'mndw-reorder-live-region';
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');
  region.setAttribute('aria-atomic', 'true');

  const target = nearestDialog(list) ?? (root instanceof ShadowRoot ? root : document.body);

  target.append(region);

  return region;
};

const getRows = (list: HTMLElement): HTMLElement[] => {
  return [...list.querySelectorAll<HTMLElement>('[data-mndw-reorder-id]')]
    .filter((row) => row.closest('[data-mndw-reorder-root]') === list);
};

const getRelatedRows = (list: HTMLElement, id: string): HTMLElement[] => {
  return [...list.querySelectorAll<HTMLElement>('[data-mndw-reorder-with]')]
    .filter((row) => row.dataset.mndwReorderWith === id && row.closest('[data-mndw-reorder-root]') === list);
};

export class ReorderController {
  public readonly attachment: AttachedReorder;

  private options: ReorderOptions;

  private session: PointerSession | undefined;

  private settling: DragLayer | undefined;

  private region: HTMLElement | undefined;

  private readonly toggle = {value: false};

  constructor(private readonly list: HTMLElement, options: ReorderOptions) {
    this.options = options;
    this.attachment = Object.assign(() => this.detach(), {
      update: (next: ReorderOptions) => this.update(next),
      cancel: () => this.cancel(),
      detach: () => this.detach(),
    });
    ensureReorderStyles(list);
    list.setAttribute('data-mndw-reorder-root', '');
    this.region = options.announce === undefined ? createRegion(list) : undefined;
    list.addEventListener('pointerdown', this.handlePointerDown);
  }

  public update(options: ReorderOptions): void {
    this.options = options;

    if (options.announce !== undefined && this.region !== undefined) {
      this.region.remove();
      this.region = undefined;
    }

    if (options.announce === undefined && this.region === undefined) {
      this.region = createRegion(this.list);
    }

    if (options.disabled === true) {
      this.cancel();
    }
  }

  public cancel(): void {
    this.finish(false);
  }

  public moveForTesting(id: string, to: {parentId: string | null; index: number}): Promise<void> {
    const entries = readReorderEntries(this.list);
    const from = reorderPosition(entries, id);
    const siblings = reorderEntriesFor(entries, to.parentId).filter((entry) => entry.id !== id);

    if (from === undefined) {
      return Promise.resolve();
    }

    const index = Math.max(0, Math.min(to.index, siblings.length));
    const move: ReorderMove = {
      id,
      from,
      to: {parentId: to.parentId, index},
      beforeId: siblings[index]?.id ?? null,
      via: 'pointer',
    };

    if (from.parentId === move.to.parentId && from.index === move.to.index) {
      return Promise.resolve();
    }

    return completeReorderMove(this.list, this.options, move, this.region, this.toggle);
  }

  public detach(): void {
    if (ATTACHED.get(this.list) !== this) {
      return;
    }

    this.cancel();
    this.settling?.remove();
    this.settling = undefined;
    this.list.removeEventListener('pointerdown', this.handlePointerDown);
    this.list.removeAttribute('data-mndw-reorder-root');
    this.region?.remove();
    ATTACHED.delete(this.list);
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (this.session !== undefined || this.options.disabled === true || !event.isPrimary || event.button !== 0) {
      return;
    }

    const path = event.composedPath();
    const handle = path.find((target): target is HTMLElement => {
      return target instanceof HTMLElement && target.hasAttribute('data-mndw-reorder-handle');
    });

    if (
      handle === undefined
      || !this.list.contains(handle)
      || handle.hasAttribute('disabled')
      || handle.getAttribute('aria-disabled') === 'true'
      || handle.matches(':disabled')
    ) {
      return;
    }

    const nearestList = handle.closest<HTMLElement>('[data-mndw-reorder-root]');
    const row = handle.closest<HTMLElement>('[data-mndw-reorder-id]');

    if (nearestList !== this.list || row === null || !this.list.contains(row)) {
      return;
    }

    this.settling?.remove();
    this.settling = undefined;

    const point = {clientX: event.clientX, clientY: event.clientY};
    const session: PointerSession = {
      rowId: row.dataset.mndwReorderId ?? '',
      pointerId: event.pointerId,
      handle,
      start: point,
      point,
      dragging: false,
      target: undefined,
      layer: undefined,
      frame: undefined,
      previousFrameTime: undefined,
      fractionalScroll: 0,
      structure: rowStructure(this.list),
      observer: undefined,
    };

    this.session = session;

    session.observer = new MutationObserver(() => this.checkStructure(session));
    session.observer.observe(this.list, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-mndw-reorder-id'],
    });
    session.observer.observe(document.documentElement, {subtree: true, childList: true});

    handle.setPointerCapture?.(event.pointerId);
    document.addEventListener('pointermove', this.handlePointerMove, true);
    document.addEventListener('pointerup', this.handlePointerUp, true);
    document.addEventListener('pointercancel', this.handlePointerCancel, true);
    document.addEventListener('lostpointercapture', this.handlePointerCancel, true);
    document.addEventListener('contextmenu', this.preventDefault, true);
    document.addEventListener('selectstart', this.preventDefault, true);
    document.addEventListener('keydown', this.handleKeyDown, true);
    document.addEventListener('scroll', this.handleScroll, true);
    document.addEventListener('visibilitychange', this.handleVisibility);
    window.addEventListener('scroll', this.handleScroll);
    window.addEventListener('blur', this.handleBlur);
  };

  private readonly preventDefault = (event: Event): void => {
    event.preventDefault();
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    const session = this.session;

    if (session?.pointerId !== event.pointerId) {
      return;
    }

    if (event.pointerType === 'mouse' && event.buttons === 0) {
      this.finish(false);

      return;
    }

    session.point = {clientX: event.clientX, clientY: event.clientY};

    if (!session.dragging) {
      if (
        Math.hypot(session.point.clientX - session.start.clientX, session.point.clientY - session.start.clientY)
          < DRAG_THRESHOLD
      ) {
        return;
      }

      session.dragging = true;
      this.list.setAttribute('data-mndw-reorder-active', '');

      const row = findReorderEntry(readReorderEntries(this.list), session.rowId)?.element;

      if (row === undefined) {
        this.finish(false);

        return;
      }

      row.setAttribute('data-mndw-reorder-dragging', '');

      for (const related of getRelatedRows(this.list, session.rowId)) {
        related.setAttribute('data-mndw-reorder-dragging', '');
      }

      session.layer = new DragLayer(this.list, row, session.start, this.options);
    }

    session.layer?.move(session.point);
    this.refresh(session);
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    const session = this.session;

    if (session?.pointerId !== event.pointerId) {
      return;
    }

    if (!session.dragging) {
      this.finish(false);

      return;
    }

    session.point = {clientX: event.clientX, clientY: event.clientY};
    this.refresh(session);

    if (this.session !== session) {
      return;
    }

    const entries = readReorderEntries(this.list);
    const from = reorderPosition(entries, session.rowId);
    const target = session.target;
    const move = from === undefined || target === undefined ? undefined : {
      id: session.rowId,
      from,
      to: {parentId: target.parentId, index: target.index},
      beforeId: moveBeforeId(entries, session.rowId, target),
      via: 'pointer' as const,
    };
    const shouldMove = move !== undefined
      && (move.from.parentId !== move.to.parentId || move.from.index !== move.to.index);

    if (shouldMove && move !== undefined) {
      const layer = session.layer;

      this.finish(false, true);
      void completeReorderMove(this.list, this.options, move, this.region, this.toggle, (place) => {
        if (place === undefined) {
          if (this.settling === layer) {
            this.settling = undefined;
          }

          layer?.remove();
        } else if (layer !== undefined && this.session === undefined) {
          this.settling = layer;
          layer?.land(place);
        } else {
          layer?.remove();
        }
      });

      return;
    }

    window.requestAnimationFrame(() => {
      const handle = findHandle(this.list, session.rowId);

      if (handle !== undefined) {
        handle.focus();
      }
    });
    this.finish(true);
  };

  private readonly handlePointerCancel = (event: Event): void => {
    const session = this.session;

    if (session !== undefined && (!(event instanceof PointerEvent) || event.pointerId === session.pointerId)) {
      this.finish(false);
    }
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') {
      return;
    }

    if (this.session?.dragging === true) {
      event.preventDefault();
      event.stopPropagation();
      this.finish(true);

      return;
    }

    this.finish(false);
  };

  private readonly handleScroll = (): void => {
    const session = this.session;

    if (session?.dragging === true) {
      this.refresh(session);
    }
  };

  private readonly handleVisibility = (): void => {
    if (document.hidden) {
      this.finish(false);
    }
  };

  private readonly handleBlur = (): void => {
    this.finish(false);
  };

  private checkStructure(session: PointerSession): void {
    if (this.session !== session) {
      return;
    }

    if (!this.list.isConnected || rowStructure(this.list) !== session.structure) {
      this.finish(false);
    }
  }

  private getScroller(): HTMLElement | undefined {
    const scroller = this.options.scroller === undefined ? findScrollParent(this.list) : this.options.scroller();

    if (
      scroller === undefined
      || scroller === document.body
      || scroller === document.documentElement
      || scroller === document.scrollingElement
    ) {
      return undefined;
    }

    return scroller;
  }

  private refresh(session: PointerSession): void {
    if (this.session !== session) {
      return;
    }

    if (!this.list.isConnected) {
      this.finish(false);

      return;
    }

    const entries = readReorderEntries(this.list);
    const own = findReorderEntry(entries, session.rowId);

    if (own === undefined) {
      this.finish(false);

      return;
    }

    const gap = reorderGap(this.list, entries);

    session.target = resolveDrop(session.point, entries, {id: session.rowId, isGroup: own.group !== undefined}, gap);
    this.updateMarkers(session, entries);

    const bounds = this.options.lineBounds?.() ?? this.defaultBounds();

    session.layer?.setLine(session.target?.line, bounds);
    this.scheduleScroll(session);
  }

  private updateMarkers(session: PointerSession, entries: readonly DragEntry[]): void {
    for (const row of [...getRows(this.list), ...getRelatedRows(this.list, session.rowId)]) {
      row.removeAttribute('data-mndw-reorder-target');
    }

    if (session.target?.parentId !== null && session.target?.parentId !== undefined) {
      entries.find((entry) => entry.id === session.target?.parentId)?.element
        .setAttribute('data-mndw-reorder-target', '');
    }
  }

  private defaultBounds(): Rect {
    const scroller = this.getScroller();

    if (scroller !== undefined) {
      return rectOf(scroller);
    }

    return {top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth};
  }

  private scrollSpeed(session: PointerSession): number {
    const bounds = this.defaultBounds();

    return edgeScrollSpeed(session.point.clientY, bounds.top, bounds.bottom);
  }

  private scheduleScroll(session: PointerSession): void {
    if (session.frame === undefined && this.scrollSpeed(session) !== 0) {
      session.frame = window.requestAnimationFrame((time) => this.runScrollFrame(session, time));
    }
  }

  private runScrollFrame(session: PointerSession, time: number): void {
    if (this.session !== session) {
      return;
    }

    session.frame = undefined;

    const speed = this.scrollSpeed(session);

    if (speed === 0) {
      session.previousFrameTime = undefined;

      return;
    }

    const elapsed = session.previousFrameTime === undefined
      ? 1000 / 60
      : Math.min(MAX_FRAME_DELTA_MS, Math.max(0, time - session.previousFrameTime));
    const requested = speed * elapsed / 1000 + session.fractionalScroll;
    const scroller = this.getScroller();
    const pageScroller = document.scrollingElement ?? document.documentElement;
    const before = scroller?.scrollTop ?? pageScroller.scrollTop;
    const limit = scroller === undefined
      ? Math.max(0, pageScroller.scrollHeight - pageScroller.clientHeight)
      : Math.max(0, scroller.scrollHeight - scroller.clientHeight);

    session.previousFrameTime = time;

    if ((requested < 0 && before <= 0) || (requested > 0 && before >= limit)) {
      session.fractionalScroll = 0;
      session.previousFrameTime = undefined;

      return;
    }

    const next = Math.max(0, Math.min(limit, before + requested));

    if (scroller === undefined) {
      pageScroller.scrollTop = next;
    } else {
      scroller.scrollTop = next;
    }

    session.fractionalScroll = requested - (next - before);
    this.refresh(session);

    if (this.session === session && session.frame === undefined) {
      session.frame = window.requestAnimationFrame((nextTime) => this.runScrollFrame(session, nextTime));
    }
  }

  private finish(settle: boolean, retainLayer = false): void {
    const session = this.session;

    if (session === undefined) {
      return;
    }

    this.session = undefined;
    session.observer?.disconnect();

    if (session.frame !== undefined) {
      window.cancelAnimationFrame(session.frame);
    }

    document.removeEventListener('pointermove', this.handlePointerMove, true);
    document.removeEventListener('pointerup', this.handlePointerUp, true);
    document.removeEventListener('pointercancel', this.handlePointerCancel, true);
    document.removeEventListener('lostpointercapture', this.handlePointerCancel, true);
    document.removeEventListener('contextmenu', this.preventDefault, true);
    document.removeEventListener('selectstart', this.preventDefault, true);
    document.removeEventListener('keydown', this.handleKeyDown, true);
    document.removeEventListener('scroll', this.handleScroll, true);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('scroll', this.handleScroll);
    window.removeEventListener('blur', this.handleBlur);

    if (session.handle.hasPointerCapture?.(session.pointerId) === true) {
      session.handle.releasePointerCapture(session.pointerId);
    }

    for (const row of [...getRows(this.list), ...getRelatedRows(this.list, session.rowId)]) {
      row.removeAttribute('data-mndw-reorder-dragging');
      row.removeAttribute('data-mndw-reorder-target');
    }

    this.list.removeAttribute('data-mndw-reorder-active');

    if (settle && session.layer !== undefined) {
      this.settling = session.layer;
      session.layer.setLine(undefined, this.defaultBounds());
      session.layer.settle(() => findReorderEntry(readReorderEntries(this.list), session.rowId)?.rect);
    } else if (retainLayer && session.layer !== undefined) {
      this.settling = session.layer;
      session.layer.setLine(undefined, this.defaultBounds());
    } else {
      session.layer?.remove();
    }
  }
}

export const moveReorderRowForTesting = (
  list: HTMLElement,
  id: string,
  to: {parentId: string | null; index: number},
): Promise<void> => {
  const controller = ATTACHED.get(list);

  if (controller === undefined) {
    throw new Error('Attach reorder before moving a row in a test.');
  }

  return controller.moveForTesting(id, to);
};

export const attachReorder = (list: HTMLElement, options: ReorderOptions): AttachedReorder => {
  const attached = ATTACHED.get(list);

  if (attached !== undefined) {
    attached.update(options);

    return attached.attachment;
  }

  const controller = new ReorderController(list, options);

  ATTACHED.set(list, controller);

  return controller.attachment;
};
