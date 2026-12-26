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
  reorderPlaces,
  reorderPosition,
  resolveDrop,
} from './drop-geometry.js';
import {ensureReorderStyles} from './reorder-styles.js';
import type {
  AttachedReorder,
  Point,
  Rect,
  ReorderAnnouncementKind,
  ReorderLabelValues,
  ReorderMove,
  ReorderOptions,
  ReorderPosition,
} from './reorder-types.js';

export type {
  AttachedReorder,
  ReorderAnnouncementKind,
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

interface KeyboardSession {
  rowId: string;
  handle: HTMLElement;
  from: {parentId: string | null; index: number};
  target: DropTarget;
  places: DropTarget[];
  structure: string;
  layer: DragLayer;
  observer: MutationObserver;
}

type MoveDirection = 'up' | 'down';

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
  return template.replace(
    /\{(label|pos|total|group|index)\}/g,
    (_match, key: string) => {
      return String(values[key as keyof typeof values] ?? '');
    },
  );
};

const textLabels = (options: ReorderOptions): Required<NonNullable<ReorderOptions['labels']>> => {
  return {
    pickedUp: options.labels?.pickedUp ?? ((values) => format(getMndwUiText('reorder.pickedUp'), values)),
    help: options.labels?.help ?? (() => getMndwUiText('reorder.help')),
    position: options.labels?.position ?? ((values) => format(getMndwUiText('reorder.position'), values)),
    positionInGroup: options.labels?.positionInGroup
      ?? ((values) => format(getMndwUiText('reorder.positionInGroup'), values)),
    moved: options.labels?.moved ?? ((values) => format(getMndwUiText('reorder.moved'), values)),
    movedInGroup: options.labels?.movedInGroup
      ?? ((values) => format(getMndwUiText('reorder.movedInGroup'), values)),
    canceled: options.labels?.canceled ?? ((values) => format(getMndwUiText('reorder.canceled'), values)),
    itemFallback: options.labels?.itemFallback ?? ((index) => format(getMndwUiText('reorder.itemFallback'), {index})),
  };
};

const positionValues = (
  entries: readonly DragEntry[],
  id: string,
  position: {parentId: string | null; index: number},
  options: ReorderOptions,
  afterMove = false,
): ReorderLabelValues => {
  const labels = textLabels(options);
  const siblings = reorderEntriesFor(entries, position.parentId);
  const row = findReorderEntry(entries, id)?.element;
  const label = row?.dataset.mndwReorderLabel ?? labels.itemFallback(position.index + 1);
  const group = position.parentId === null
    ? ''
    : entries.find((entry) => entry.id === position.parentId)?.element.dataset.mndwReorderLabel
      ?? labels.itemFallback((entries.findIndex((entry) => entry.id === position.parentId)) + 1);

  const total = afterMove ? siblings.filter((entry) => entry.id !== id).length + 1 : siblings.length;

  return {label, pos: position.index + 1, total, group};
};

const announceText = (
  text: string,
  kind: ReorderAnnouncementKind,
  options: ReorderOptions,
  region: HTMLElement | undefined,
  toggle: {value: boolean},
): void => {
  if (options.announce !== undefined) {
    options.announce(text, kind);

    return;
  }

  if (region !== undefined) {
    toggle.value = !toggle.value;
    region.textContent = toggle.value ? `${text}\u200b` : text;
  }
};

const announceReorder = (
  entries: readonly DragEntry[],
  id: string,
  kind: ReorderAnnouncementKind,
  options: ReorderOptions,
  region: HTMLElement | undefined,
  toggle: {value: boolean},
  position?: ReorderPosition,
): void => {
  if (kind === 'canceled' && findReorderEntry(entries, id) === undefined) {
    return;
  }

  const currentPosition = position ?? reorderPosition(entries, id) ?? {parentId: null, index: 0};
  const values = positionValues(entries, id, currentPosition, options, kind === 'position');
  const labels = textLabels(options);
  let text: string;

  if (kind === 'picked-up') {
    const place = currentPosition.parentId === null ? labels.position(values) : labels.positionInGroup(values);

    text = `${labels.pickedUp(values)} ${place}. ${labels.help()}`;
  } else if (kind === 'position') {
    text = currentPosition.parentId === null ? labels.position(values) : labels.positionInGroup(values);
  } else if (kind === 'moved') {
    text = currentPosition.parentId === null ? labels.moved(values) : labels.movedInGroup(values);
  } else {
    text = labels.canceled(values);
  }

  announceText(text, kind, options, region, toggle);
};

const findRow = (list: HTMLElement, id: string): HTMLElement | undefined => {
  return [...list.querySelectorAll<HTMLElement>('[data-mndw-reorder-id]')]
    .find((candidate) => candidate.dataset.mndwReorderId === id);
};

const findHandle = (list: HTMLElement, id: string): HTMLElement | undefined => {
  const row = findRow(list, id);

  return row === undefined
    ? undefined
    : [...row.querySelectorAll<HTMLElement>('[data-mndw-reorder-handle]')]
      .find((handle) => handle.closest('[data-mndw-reorder-id]') === row);
};

const findMoveButton = (list: HTMLElement, id: string, direction: MoveDirection): HTMLElement | undefined => {
  const row = findRow(list, id);

  return row === undefined
    ? undefined
    : [...row.querySelectorAll<HTMLElement>('[data-mndw-reorder-move]')]
      .find((button) => {
        return button.closest('[data-mndw-reorder-id]') === row && button.dataset.mndwReorderMove === direction;
      });
};

const isDisabled = (element: HTMLElement): boolean => {
  return element.hasAttribute('disabled') || element.getAttribute('aria-disabled') === 'true'
    || element.matches(':disabled');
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
  focusDirection?: MoveDirection,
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
  const focusCandidates: MoveDirection[] = focusDirection === undefined
    ? []
    : [focusDirection, focusDirection === 'up' ? 'down' : 'up'];
  const moveButton = focusCandidates
    .map((direction) => findMoveButton(list, move.id, direction))
    .find((button) => button !== undefined && !isDisabled(button));

  if (moveButton !== undefined) {
    moveButton.focus();
  } else if (handle !== undefined) {
    handle.focus();
  } else {
    list.focus();
  }

  const moved = accepted !== false
    && current !== undefined
    && (current.parentId !== move.from.parentId || current.index !== move.from.index);

  if (moved && current !== undefined) {
    announceReorder(entries, move.id, 'moved', options, region, toggle, current);
  } else if (move.via !== 'pointer') {
    announceReorder(entries, move.id, 'canceled', options, region, toggle);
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

  private keyboardSession: KeyboardSession | undefined;

  private settling: DragLayer | undefined;

  private region: HTMLElement | undefined;

  private readonly toggle = {value: false};

  constructor(private readonly list: HTMLElement, options: ReorderOptions) {
    this.options = options;
    this.attachment = Object.assign(
      () => this.detach(),
      {
        update: (next: ReorderOptions) => this.update(next),
        cancel: () => this.cancel(),
        detach: () => this.detach(),
      },
    );

    ensureReorderStyles(list);
    list.setAttribute('data-mndw-reorder-root', '');

    this.region = options.announce === undefined ? createRegion(list) : undefined;

    list.addEventListener('pointerdown', this.handlePointerDown);
    list.addEventListener('click', this.handleClick);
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
    this.finishKeyboard(true);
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
    this.list.removeEventListener('click', this.handleClick);
    this.list.removeAttribute('data-mndw-reorder-root');
    this.region?.remove();
    ATTACHED.delete(this.list);
  }

  private readonly handleClick = (event: MouseEvent): void => {
    if (this.keyboardSession !== undefined && this.options.disabled === true) {
      event.preventDefault();
      this.finishKeyboard(true, true);

      return;
    }

    const path = event.composedPath();
    const moveButton = path.find((target): target is HTMLElement => {
      return target instanceof HTMLElement && target.hasAttribute('data-mndw-reorder-move');
    });

    if (moveButton !== undefined) {
      this.finishKeyboard(true);
      this.handleMoveButton(event, moveButton);

      return;
    }

    if (
      event.detail !== 0
      || event.ctrlKey
      || event.altKey
      || event.metaKey
      || this.options.disabled === true
      || this.session !== undefined
    ) {
      return;
    }

    const handle = path.find((target): target is HTMLElement => {
      return target instanceof HTMLElement && target.hasAttribute('data-mndw-reorder-handle');
    });

    if (handle === undefined || !this.list.contains(handle) || isDisabled(handle)) {
      return;
    }

    const row = handle.closest<HTMLElement>('[data-mndw-reorder-id]');

    if (row === null || handle.closest('[data-mndw-reorder-root]') !== this.list) {
      return;
    }

    event.preventDefault();

    if (this.keyboardSession?.handle === handle) {
      this.dropKeyboard();

      return;
    }

    this.finishKeyboard(true);
    this.startKeyboard(handle, row);
  };

  private handleMoveButton(event: MouseEvent, button: HTMLElement): void {
    const direction = button.dataset.mndwReorderMove;
    const row = button.closest<HTMLElement>('[data-mndw-reorder-id]');

    if (
      (direction !== 'up' && direction !== 'down')
      || row === null
      || button.closest('[data-mndw-reorder-root]') !== this.list
      || !this.list.contains(button)
      || this.options.disabled === true
      || this.session !== undefined
      || isDisabled(button)
    ) {
      return;
    }

    const id = row.dataset.mndwReorderId;
    const entries = readReorderEntries(this.list);
    const from = id === undefined ? undefined : reorderPosition(entries, id);

    if (id === undefined || from === undefined) {
      return;
    }

    const places = this.placesFor(entries, id);
    const currentIndex = places.findIndex((place) => this.samePlace(place, from));
    const target = places[currentIndex + (direction === 'up' ? -1 : 1)];

    if (target === undefined) {
      return;
    }

    event.preventDefault();

    const move: ReorderMove = {
      id,
      from,
      to: {parentId: target.parentId, index: target.index},
      beforeId: moveBeforeId(entries, id, target),
      via: 'button',
    };

    void completeReorderMove(this.list, this.options, move, this.region, this.toggle, undefined, direction);
  }

  private startKeyboard(handle: HTMLElement, row: HTMLElement): void {
    const id = row.dataset.mndwReorderId;
    const entries = readReorderEntries(this.list);
    const from = id === undefined ? undefined : reorderPosition(entries, id);
    const places = id === undefined ? [] : this.placesFor(entries, id);
    const index = from === undefined ? -1 : places.findIndex((place) => this.samePlace(place, from));
    const target = places[index];

    if (id === undefined || from === undefined || target === undefined) {
      return;
    }

    this.settling?.remove();

    this.settling = undefined;

    this.list.setAttribute('data-mndw-reorder-active', '');
    row.setAttribute('data-mndw-reorder-dragging', '');

    for (const related of getRelatedRows(this.list, id)) {
      related.setAttribute('data-mndw-reorder-dragging', '');
    }

    const layer = new DragLayer(this.list, row, {clientX: 0, clientY: 0}, this.options, false);
    const session: KeyboardSession = {
      rowId: id,
      handle,
      from,
      target,
      places,
      structure: rowStructure(this.list),
      layer,
      observer: new MutationObserver(() => this.checkKeyboardStructure(session)),
    };

    this.keyboardSession = session;

    session.observer.observe(
      this.list,
      {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-mndw-reorder-id'],
      },
    );
    session.observer.observe(document.documentElement, {subtree: true, childList: true});
    document.addEventListener('keydown', this.handleKeyboardKeyDown, true);
    document.addEventListener('focusin', this.handleFocusIn, true);
    document.addEventListener('focusout', this.handleFocusOut, true);
    document.addEventListener('visibilitychange', this.handleVisibility);
    window.addEventListener('blur', this.handleKeyboardBlur);
    layer.setLine(target.line, this.getLineBounds());
    announceReorder(entries, id, 'picked-up', this.options, this.region, this.toggle, target);
  }

  private dropKeyboard(): void {
    const session = this.keyboardSession;

    if (session === undefined) {
      return;
    }

    const entries = readReorderEntries(this.list);
    const from = reorderPosition(entries, session.rowId);
    const move: ReorderMove | undefined = from === undefined ? undefined : {
      id: session.rowId,
      from,
      to: {parentId: session.target.parentId, index: session.target.index},
      beforeId: moveBeforeId(entries, session.rowId, session.target),
      via: 'keyboard',
    };
    const changed = move !== undefined
      && (move.from.parentId !== move.to.parentId || move.from.index !== move.to.index);

    this.finishKeyboard(false);

    if (!changed || move === undefined) {
      announceReorder(entries, session.rowId, 'canceled', this.options, this.region, this.toggle);
      findHandle(this.list, session.rowId)?.focus();

      return;
    }

    void completeReorderMove(this.list, this.options, move, this.region, this.toggle);
  }

  private readonly handleKeyboardKeyDown = (event: KeyboardEvent): void => {
    const session = this.keyboardSession;

    if (session === undefined) {
      return;
    }

    if (this.options.disabled === true) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
      } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
      }

      this.finishKeyboard(true, true);

      return;
    }

    if (!this.list.isConnected) {
      this.finishKeyboard(true);

      return;
    }

    if (event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.finishKeyboard(true, true);

      return;
    }

    if (event.key === 'Tab') {
      this.finishKeyboard(true);

      return;
    }

    let target: DropTarget | undefined;

    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();

      target = this.stepKeyboard(session, event.key === 'ArrowUp' ? -1 : 1);
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();

      target = this.edgeKeyboard(session, event.key === 'Home' ? 'first' : 'last');
    }

    if (target !== undefined) {
      this.selectKeyboardTarget(session, target);
    }
  };

  private readonly handleFocusIn = (event: FocusEvent): void => {
    const session = this.keyboardSession;

    if (session !== undefined && !event.composedPath().includes(session.handle)) {
      const handle = event.composedPath().find((target): target is HTMLElement => {
        return target instanceof HTMLElement && target.hasAttribute('data-mndw-reorder-handle');
      });
      const row = handle?.closest<HTMLElement>('[data-mndw-reorder-id]');

      if (handle !== undefined && row?.dataset.mndwReorderId === session.rowId) {
        session.handle = handle;
      } else {
        this.finishKeyboard(true);
      }
    }
  };

  private readonly handleFocusOut = (event: FocusEvent): void => {
    const session = this.keyboardSession;

    if (session === undefined || !event.composedPath().includes(session.handle)) {
      return;
    }

    queueMicrotask(() => {
      if (this.keyboardSession !== session) {
        return;
      }

      const active = this.activeElementForList();
      const handle = active instanceof HTMLElement && active.hasAttribute('data-mndw-reorder-handle')
        ? active
        : undefined;
      const row = handle?.closest<HTMLElement>('[data-mndw-reorder-id]');

      if (handle !== undefined && row?.dataset.mndwReorderId === session.rowId) {
        session.handle = handle;
      } else {
        this.finishKeyboard(true);
      }
    });
  };

  private activeElementForList(): Element | null {
    const root = this.list.getRootNode();

    return root instanceof ShadowRoot ? root.activeElement : document.activeElement;
  }

  private readonly handleKeyboardBlur = (): void => {
    this.finishKeyboard(true);
  };

  private stepKeyboard(session: KeyboardSession, direction: -1 | 1): DropTarget | undefined {
    const current = session.places.findIndex((place) => this.samePlace(place, session.target));
    let next = current + direction;
    let candidate = session.places[next];

    while (candidate !== undefined && this.samePlace(candidate, session.from)) {
      next += direction;
      candidate = session.places[next];
    }

    return candidate;
  }

  private edgeKeyboard(session: KeyboardSession, edge: 'first' | 'last'): DropTarget | undefined {
    const places = edge === 'first' ? session.places : [...session.places].reverse();

    return places.find((place) => !this.samePlace(place, session.from));
  }

  private samePlace(
    first: {parentId: string | null; index: number},
    second: {parentId: string | null; index: number},
  ): boolean {
    return first.parentId === second.parentId && first.index === second.index;
  }

  private placesFor(entries: readonly DragEntry[], id: string): DropTarget[] {
    return reorderPlaces(entries, id, reorderGap(this.list, entries));
  }

  private selectKeyboardTarget(session: KeyboardSession, target: DropTarget): void {
    if (this.keyboardSession !== session) {
      return;
    }

    session.target = target;

    const entries = readReorderEntries(this.list);

    this.updateKeyboardMarkers(session, entries);
    session.layer.setLine(target.line, this.getLineBounds());

    if (this.scrollLineIntoView(target.line.top)) {
      this.refreshKeyboardSession(session);
    }

    announceReorder(entries, session.rowId, 'position', this.options, this.region, this.toggle, target);
  }

  private updateKeyboardMarkers(session: KeyboardSession, entries: readonly DragEntry[]): void {
    for (const row of [...getRows(this.list), ...getRelatedRows(this.list, session.rowId)]) {
      row.removeAttribute('data-mndw-reorder-target');
    }

    const row = findReorderEntry(entries, session.rowId)?.element;

    row?.setAttribute('data-mndw-reorder-dragging', '');

    for (const related of getRelatedRows(this.list, session.rowId)) {
      related.setAttribute('data-mndw-reorder-dragging', '');
    }

    if (session.target.parentId !== null) {
      entries.find((entry) => entry.id === session.target.parentId)?.element
        .setAttribute('data-mndw-reorder-target', '');
    }
  }

  private scrollLineIntoView(top: number): boolean {
    const bounds = this.getLineBounds();
    const delta = top < bounds.top ? top - bounds.top : top > bounds.bottom ? top - bounds.bottom : 0;

    if (delta === 0) {
      return false;
    }

    const scroller = this.getScroller();

    if (scroller === undefined) {
      const pageScroller = document.scrollingElement ?? document.documentElement;

      pageScroller.scrollTop += delta;
    } else {
      scroller.scrollTop += delta;
    }

    return true;
  }

  private checkKeyboardStructure(session: KeyboardSession): void {
    if (this.keyboardSession !== session) {
      return;
    }

    if (!this.list.isConnected || rowStructure(this.list) !== session.structure) {
      this.finishKeyboard(true, this.shouldRestoreFocus());

      return;
    }

    const handle = findHandle(this.list, session.rowId);

    if (handle === undefined) {
      this.finishKeyboard(true, this.shouldRestoreFocus());

      return;
    }

    if (handle !== session.handle) {
      session.handle = handle;

      handle.focus();
    }

    const entries = readReorderEntries(this.list);

    if (this.refreshKeyboardSession(session, entries) === undefined) {
      this.finishKeyboard(true, this.shouldRestoreFocus());

      return;
    }
  }

  private refreshKeyboardSession(
    session: KeyboardSession,
    entries: readonly DragEntry[] = readReorderEntries(this.list),
  ): DropTarget | undefined {
    if (this.keyboardSession !== session) {
      return undefined;
    }

    const places = this.placesFor(entries, session.rowId);
    const target = places.find((place) => this.samePlace(place, session.target));

    if (target === undefined) {
      return undefined;
    }

    session.places = places;
    session.target = target;

    this.updateKeyboardMarkers(session, entries);
    session.layer.setLine(target.line, this.getLineBounds());

    return target;
  }

  private shouldRestoreFocus(): boolean {
    const active = this.activeElementForList();

    return active === null || active === document.body || !active.isConnected;
  }

  private finishKeyboard(announce: boolean, restoreFocus = false): void {
    const session = this.keyboardSession;

    if (session === undefined) {
      return;
    }

    this.keyboardSession = undefined;

    session.observer.disconnect();
    document.removeEventListener('keydown', this.handleKeyboardKeyDown, true);
    document.removeEventListener('focusin', this.handleFocusIn, true);
    document.removeEventListener('focusout', this.handleFocusOut, true);
    document.removeEventListener('visibilitychange', this.handleVisibility);
    window.removeEventListener('blur', this.handleKeyboardBlur);

    for (const row of [...getRows(this.list), ...getRelatedRows(this.list, session.rowId)]) {
      row.removeAttribute('data-mndw-reorder-dragging');
      row.removeAttribute('data-mndw-reorder-target');
    }

    if (this.session === undefined) {
      this.list.removeAttribute('data-mndw-reorder-active');
    }

    session.layer.remove();

    if (announce) {
      announceReorder(readReorderEntries(this.list), session.rowId, 'canceled', this.options, this.region, this.toggle);
    }

    if (restoreFocus && this.list.isConnected) {
      (findHandle(this.list, session.rowId) ?? this.list).focus();
    }
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    const path = event.composedPath();
    const handle = path.find((target): target is HTMLElement => {
      return target instanceof HTMLElement && target.hasAttribute('data-mndw-reorder-handle');
    });

    if (this.keyboardSession !== undefined && handle !== undefined) {
      this.finishKeyboard(true);
    }

    if (this.session !== undefined || this.options.disabled === true || !event.isPrimary || event.button !== 0) {
      return;
    }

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

    session.observer.observe(
      this.list,
      {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['data-mndw-reorder-id'],
      },
    );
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

    if (this.options.disabled === true) {
      this.finish(true);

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

    if (this.options.disabled === true) {
      this.finish(true);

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
      void completeReorderMove(
        this.list,
        this.options,
        move,
        this.region,
        this.toggle,
        (place) => {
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
        },
      );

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
      this.finishKeyboard(true);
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

    const bounds = this.getLineBounds();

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

  private getLineBounds(): Rect {
    return this.options.lineBounds?.() ?? this.defaultBounds();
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

    if (this.options.disabled === true) {
      this.finish(true);

      return;
    }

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
