import type {DropLine} from './drop-geometry.js';
import type {Point, Rect, ReorderOptions, ReorderPreview} from './reorder-types.js';

export const SETTLE_MS = 180;

const PREVIEW_CLASS = 'mndw-reorder-preview';

const prefersReducedMotion = (): boolean => {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
};

const previewPosition = (point: Point, offset: Point): Point => {
  return {clientX: point.clientX - offset.clientX, clientY: point.clientY - offset.clientY};
};

const rectOf = (element: Element): Rect => {
  const {top, bottom, left, right, width, height} = element.getBoundingClientRect();

  return {top, bottom, left, right, width, height};
};

export const stripCopyAttributes = (element: HTMLElement): void => {
  for (const attribute of [...element.attributes]) {
    if (
      attribute.name === 'id'
      || attribute.name === 'tabindex'
      || attribute.name === 'for'
      || (attribute.name === 'name' && element.matches('input, select, textarea, button'))
      || attribute.name.startsWith('data-mndw-reorder-')
    ) {
      element.removeAttribute(attribute.name);
    }
  }
};

const copyOf = (source: HTMLElement): HTMLElement => {
  const row = source.cloneNode(true) as HTMLElement;
  const copy = source.localName === 'li' ? document.createElement('ul') : row;

  row.querySelectorAll('[data-mndw-reorder-skip]').forEach((element) => element.remove());

  for (const element of [row, ...row.querySelectorAll<HTMLElement>('*')]) {
    stripCopyAttributes(element);
  }

  row.removeAttribute('data-mndw-reorder-dragging');
  copy.classList.add(PREVIEW_CLASS);
  copy.setAttribute('aria-hidden', 'true');
  copy.setAttribute('inert', '');

  if (copy !== row) {
    copy.append(row);
  }

  return copy;
};

const asPreviewResult = (preview: ReorderPreview): {element: HTMLElement; remove: () => void} => {
  if (preview instanceof HTMLElement) {
    return {element: preview, remove: () => preview.remove()};
  }

  return {element: preview.element, remove: preview.remove ?? (() => preview.element.remove())};
};

export class DragLayer {
  private readonly root: HTMLElement;

  private readonly line: HTMLElement;

  private readonly preview: HTMLElement | undefined;

  private readonly cleanupPreview: () => void;

  private readonly offset: Point | undefined;

  private readonly reducedMotion: () => boolean;

  private frame: number | undefined;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private removed = false;

  constructor(list: HTMLElement, row: HTMLElement, start: Point, options: ReorderOptions, showPreview = true) {
    const rootNode = list.getRootNode();
    const container = options.previewContainer?.()
      ?? (rootNode instanceof ShadowRoot ? rootNode : document.body);
    const source = showPreview
      ? [...row.querySelectorAll<HTMLElement>('[data-mndw-reorder-header]')]
        .find((header) => header.closest('[data-mndw-reorder-id]') === row) ?? row
      : undefined;
    const sourceRect = source === undefined ? undefined : rectOf(source);
    const result = source === undefined || sourceRect === undefined
      ? undefined
      : options.preview === undefined
      ? {element: copyOf(source), remove: () => undefined}
      : asPreviewResult(options.preview(row));

    this.preview = result?.element;
    this.cleanupPreview = result?.remove ?? (() => undefined);
    this.offset = sourceRect === undefined
      ? undefined
      : {clientX: start.clientX - sourceRect.left, clientY: start.clientY - sourceRect.top};
    this.reducedMotion = options.reducedMotion ?? prefersReducedMotion;
    this.root = document.createElement('div');
    this.root.className = 'mndw-reorder-layer';

    this.root.setAttribute('aria-hidden', 'true');
    this.root.setAttribute('inert', '');
    this.root.setAttribute('popover', 'manual');

    this.line = document.createElement('div');
    this.line.className = 'mndw-reorder-line';
    this.line.hidden = true;

    this.root.append(this.line);

    if (this.preview !== undefined && sourceRect !== undefined) {
      this.preview.classList.add(PREVIEW_CLASS);
      this.preview.setAttribute('aria-hidden', 'true');
      this.preview.setAttribute('inert', '');

      this.preview.style.width ||= `${sourceRect.width ?? sourceRect.right - sourceRect.left}px`;
      this.preview.style.transition = 'none';

      this.root.append(this.preview);
    }

    container.append(this.root);

    try {
      this.root.showPopover?.();
    } catch {
      // The fixed layer remains usable in browsers without the Popover API.
    }

    const previewHeight = this.preview?.getBoundingClientRect().height ?? 0;

    if (previewHeight > 0 && this.offset !== undefined && this.offset.clientY > previewHeight) {
      this.offset.clientY = previewHeight / 2;
    }

    if (showPreview) {
      this.move(start);
    }
  }

  public move(point: Point): void {
    if (this.removed || this.preview === undefined || this.offset === undefined) {
      return;
    }

    const position = previewPosition(point, this.offset);

    this.preview.style.transform = `translate3d(${position.clientX}px, ${position.clientY}px, 0)`;
  }

  public setLine(line: DropLine | undefined, bounds: Rect): void {
    if (line === undefined || line.top < bounds.top || line.top > bounds.bottom) {
      this.line.hidden = true;

      return;
    }

    const left = Math.max(line.left, bounds.left);
    const right = Math.min(line.right, bounds.right);

    if (right <= left) {
      this.line.hidden = true;

      return;
    }

    this.line.hidden = false;
    this.line.style.top = `${line.top}px`;
    this.line.style.left = `${left}px`;
    this.line.style.width = `${right - left}px`;
  }

  public settle(find: () => Rect | undefined): void {
    if (this.removed) {
      return;
    }

    if (this.preview === undefined || this.reducedMotion()) {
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

      this.land(rect);
    });
  }

  public land(rect: Rect): void {
    if (this.removed) {
      return;
    }

    if (this.preview === undefined || this.reducedMotion()) {
      this.remove();

      return;
    }

    this.preview.style.transition = 'transform var(--mndw-duration-base) var(--mndw-easing)';
    this.preview.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    this.timer = setTimeout(() => this.remove(), SETTLE_MS + 40);
  }

  public remove(): void {
    if (this.removed) {
      return;
    }

    this.removed = true;

    if (this.frame !== undefined) {
      window.cancelAnimationFrame(this.frame);

      this.frame = undefined;
    }

    if (this.timer !== undefined) {
      clearTimeout(this.timer);

      this.timer = undefined;
    }

    this.cleanupPreview();
    this.root.remove();
  }
}
