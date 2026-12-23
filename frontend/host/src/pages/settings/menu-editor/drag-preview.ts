import type {Point, Rect} from './pointer-reorder.js';

/** The class the editor styles (raised look); the preview is positioned by the inline `transform` only. */
export const DRAG_PREVIEW_CLASS = 'menu-drag-preview';

/** How long the preview takes to settle into its place, ms; also the fallback that removes it. */
export const SETTLE_MS = 180;

/** Attributes that would make the copy a second, live row: ids, the row id the editor looks rows up by, controls. */
const STRIPPED_ATTRIBUTES = ['id', 'data-row-id', 'data-control', 'tabindex'];

export interface DragPreviewOptions {
  /** The row to copy: a leaf's `li`, or the header of a group. */
  source: HTMLElement;
  /** Where the pointer is on the page when the row was grabbed; the copy keeps that offset from the row's corner. */
  grab: Point;
  /** True when movement animations must not run; the copy still follows the pointer. */
  reducedMotion?: () => boolean;
}

/** Where the copy's top left corner is when the pointer is at `point`. */
export const previewPosition = (point: Point, offset: Point): Point => {
  return {clientX: point.clientX - offset.clientX, clientY: point.clientY - offset.clientY};
};

const prefersReducedMotion = (): boolean => {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
};

/** A visual copy of the row the pointer is dragging: not part of the page's content, only something to look at. */
const copyOf = (source: HTMLElement): HTMLElement => {
  const row = source.cloneNode(true) as HTMLElement;
  // A copied `li` needs a list around it to be valid markup; a group's header is a `div`.
  const wrapper = document.createElement(source.tagName === 'LI' ? 'ul' : 'div');

  for (const element of [row, ...row.querySelectorAll('*')]) {
    for (const name of STRIPPED_ATTRIBUTES) {
      element.removeAttribute(name);
    }
  }

  // The row's buttons and its "Move to" select are live controls whose state a copy does not carry; the copy shows
  // what the row is (handle, icon, name), not what it can do.
  row.querySelectorAll('.menu-row__controls').forEach((controls) => controls.remove());

  // The source is drawn dimmed while it is dragged; the copy is the row at full strength.
  row.classList.remove('menu-row--dragging', 'menu-group--dragging');
  wrapper.className = DRAG_PREVIEW_CLASS;
  wrapper.setAttribute('aria-hidden', 'true');
  wrapper.setAttribute('inert', '');
  wrapper.append(row);

  return wrapper;
};

/**
 * The floating copy of a dragged row. It sits on the page body, fixed at the viewport's corner, and is moved with
 * `transform` alone, so following the pointer never lays anything out. It is removed by `remove()`, or by `settle()`
 * once it has landed.
 */
export class DragPreview {
  private readonly element: HTMLElement;

  private offset: Point;

  private readonly reducedMotion: () => boolean;

  private frame: number | undefined;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private removed = false;

  constructor(options: DragPreviewOptions) {
    const rect = options.source.getBoundingClientRect();

    this.reducedMotion = options.reducedMotion ?? prefersReducedMotion;
    this.offset = {clientX: options.grab.clientX - rect.left, clientY: options.grab.clientY - rect.top};
    this.element = copyOf(options.source);
    this.element.style.width = `${rect.width}px`;
    this.place(rect.left, rect.top);
    document.body.append(this.element);

    // The copy has no controls and may be shorter than the row (a wrapped row grabbed by its handle, low down): the
    // pointer must stay on the copy.
    const height = this.element.getBoundingClientRect().height;

    if (height > 0 && this.offset.clientY > height) {
      this.offset = {clientX: this.offset.clientX, clientY: height / 2};
    }
  }

  /** Follows the pointer, keeping the offset it had from the row's corner when the row was grabbed. */
  public move(point: Point): void {
    if (!this.removed) {
      const {clientX, clientY} = previewPosition(point, this.offset);

      this.place(clientX, clientY);
    }
  }

  /**
   * Moves the copy onto the place `find` gives, then removes it. `find` runs after the page had a frame to draw the
   * result of a drop, so it sees the row where it went; no place (the row is gone) or reduced motion removes the copy
   * at once.
   */
  public settle(find: () => Rect | undefined): void {
    if (this.removed) {
      return;
    }

    if (this.reducedMotion()) {
      this.remove();

      return;
    }

    this.frame = window.requestAnimationFrame(() => {
      this.frame = undefined;

      const rect = find();

      if (rect === undefined || this.removed) {
        this.remove();

        return;
      }

      this.element.style.transition = `transform ${SETTLE_MS}ms ease-out`;
      this.place(rect.left, rect.top);
      this.timer = setTimeout(() => this.remove(), SETTLE_MS + 40);
    });
  }

  /** Takes the copy off the page at once; harmless to call again. */
  public remove(): void {
    this.removed = true;

    if (this.frame !== undefined) {
      window.cancelAnimationFrame(this.frame);
      this.frame = undefined;
    }

    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }

    this.element.remove();
  }

  private place(left: number, top: number): void {
    this.element.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }
}
