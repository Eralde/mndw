/* eslint id-blacklist: 0 -- `x` and `y` are the scroll axes, as in the geometry module */
import {type CSSResult, adoptStyles} from 'lit';
import {type ScrollbarPointerTarget, wireScrollbarPointer} from './scrollbar-drag.js';
import {
  EMPTY_THUMB,
  type ScrollbarAxis,
  type ThumbGeometry,
  isAxisVisible,
  scrollPosition,
  stickyInsets,
  thumbGeometry,
} from './scrollbar-geometry.js';
import {type ScrollbarClient, type ScrollbarScheduler, sharedScrollbarScheduler} from './scrollbar-scheduler.js';
import {SCROLLBAR_LAYER_HTML, scrollbarCoreStyles, scrollbarHostStyles} from './scrollbar-styles.js';
import {stickyBase} from './sticky-base.js';

/** The host's `overscroll-behavior`. `auto` leaves the property to the page's CSS. */
export type ScrollbarOverscroll = 'auto' | 'contain' | 'none';

export interface ScrollbarOptions {
  overscroll?: ScrollbarOverscroll;
}

export interface ScrollbarHandle {
  /**
   * Stops drawing, removes the host-only sheet and restores the host's own `overscroll-behavior`. The shadow root stays
   * and is reused.
   */
  detach: () => void;
  setOverscroll: (overscroll: ScrollbarOverscroll) => void;
  /** Re-measures on the next frame, for content that changed without a resize. */
  refresh: () => void;
}

export interface ScrollbarParts {
  root: ShadowRoot;
  layer: HTMLElement;
  bar: Record<ScrollbarAxis, HTMLElement>;
  track: Record<ScrollbarAxis, HTMLElement>;
  thumb: Record<ScrollbarAxis, HTMLElement>;
  corner: HTMLElement;
  probe: HTMLElement;
  slot: HTMLSlotElement;
}

interface Reading {
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  scrollTop: number;
  scrollLeft: number;
  rtl: boolean;
  overflowX: string;
  overflowY: string;
  paddingBlockStart: number;
  paddingInlineStart: number;
  size: number;
  minThumb: number;
}

const OVERSCROLL_PROPERTY = 'overscroll-behavior';

// A shadow root cannot be removed, so the roots this module created are kept and reused on re-attach.
const partsByHost = new WeakMap<Element, ScrollbarParts>();
const active = new WeakMap<Element, ScrollbarInstance>();

const need = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) {
    throw new Error(`scrollbar: ${what} is missing`);
  }

  return value;
};

const px = (value: number): string => `${Math.round(value * 100) / 100}px`;

/**
 * Builds the bar layer in the host's shadow root (once per element). Returns `null` when the element cannot host a
 * shadow root: a `pre`, `ul`, `table` or `textarea`, or an element that already owns a foreign one.
 */
export const ensureScrollbarParts = (
  host: HTMLElement,
  styles: CSSResult[] = [scrollbarCoreStyles],
): ScrollbarParts | null => {
  const existing = partsByHost.get(host);

  if (existing) {
    return existing;
  }

  let root: ShadowRoot;

  try {
    root = host.attachShadow({mode: 'open'});
  } catch {
    return null;
  }

  adoptStyles(root, styles);

  root.innerHTML = SCROLLBAR_LAYER_HTML;

  const query = (selector: string): HTMLElement => need(root.querySelector<HTMLElement>(selector), selector);
  const parts: ScrollbarParts = {
    root,
    layer: query('.layer'),
    bar: {y: query('.bar-y'), x: query('.bar-x')},
    track: {y: query('.bar-y .track'), x: query('.bar-x .track')},
    thumb: {y: query('.bar-y .thumb'), x: query('.bar-x .thumb')},
    corner: query('.corner'),
    probe: query('.probe'),
    slot: need(root.querySelector('slot'), 'slot'),
  };

  partsByHost.set(host, parts);

  return parts;
};

class ScrollbarInstance implements ScrollbarClient, ScrollbarPointerTarget {
  public readonly layer: HTMLElement;
  public readonly bar: Record<ScrollbarAxis, HTMLElement>;
  public readonly track: Record<ScrollbarAxis, HTMLElement>;
  public readonly thumb: Record<ScrollbarAxis, HTMLElement>;
  private readonly abort = new AbortController();
  private readonly written = new Map<string, string>();
  private readonly savedOverscroll: string;
  private hostSheet: CSSStyleSheet | null = null;
  private hostStyleElement: HTMLStyleElement | null = null;
  private geometries: Record<ScrollbarAxis, ThumbGeometry> = {x: EMPTY_THUMB, y: EMPTY_THUMB};
  private isRtl = false;

  constructor(
    public readonly host: HTMLElement,
    private readonly parts: ScrollbarParts,
    private readonly scheduler: ScrollbarScheduler,
    overscroll: ScrollbarOverscroll,
  ) {
    this.layer = parts.layer;
    this.bar = parts.bar;
    this.track = parts.track;
    this.thumb = parts.thumb;
    this.savedOverscroll = host.style.getPropertyValue(OVERSCROLL_PROPERTY);

    this.setOverscroll(overscroll);
    this.start();
  }

  public geometry(axis: ScrollbarAxis): ThumbGeometry {
    return this.geometries[axis];
  }

  public rtl(): boolean {
    return this.isRtl;
  }

  public mark(): void {
    this.scheduler.mark(this);
  }

  public setOverscroll(overscroll: ScrollbarOverscroll): void {
    if (overscroll === 'auto') {
      this.restoreOverscroll();
    } else {
      this.host.style.setProperty(OVERSCROLL_PROPERTY, overscroll);
    }
  }

  public stop(): void {
    this.abort.abort();
    this.scheduler.unwatch(this);
    this.written.clear();

    this.parts.layer.hidden = true;
    delete this.parts.layer.dataset.dragging;
    this.restoreOverscroll();

    if (this.hostSheet) {
      this.parts.root.adoptedStyleSheets = this.parts.root.adoptedStyleSheets.filter(
        (sheet) => sheet !== this.hostSheet,
      );
      this.hostSheet = null;
    }

    this.hostStyleElement?.remove();

    this.hostStyleElement = null;
  }

  /** The read phase: every layout and style read of this instance, no writes. */
  public measure(): () => void {
    // Probe before the reads: the probe appends, scrolls and removes a node, which forces a layout. Doing that first
    // means no other read in the batch sees a dirty tree.
    const base = stickyBase();
    const {host} = this;
    const style = getComputedStyle(host);
    const rtl = style.direction === 'rtl';
    const probe = this.parts.probe.getBoundingClientRect();
    const reading: Reading = {
      clientWidth: host.clientWidth,
      clientHeight: host.clientHeight,
      scrollWidth: host.scrollWidth,
      scrollHeight: host.scrollHeight,
      scrollTop: host.scrollTop,
      scrollLeft: host.scrollLeft,
      rtl,
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      paddingBlockStart: Number.parseFloat(style.paddingTop) || 0,
      paddingInlineStart: Number.parseFloat(rtl ? style.paddingRight : style.paddingLeft) || 0,
      size: probe.width,
      minThumb: probe.height,
    };

    return () => this.write(reading, base);
  }

  private start(): void {
    const options = {signal: this.abort.signal, passive: true};
    const mark = (): void => this.mark();

    const hostSheet = scrollbarHostStyles.styleSheet;

    if (hostSheet) {
      this.parts.root.adoptedStyleSheets = [...this.parts.root.adoptedStyleSheets, hostSheet];
      this.hostSheet = hostSheet;
    } else {
      const style = document.createElement('style');

      style.textContent = scrollbarHostStyles.cssText;

      this.parts.root.append(style);

      this.hostStyleElement = style;
    }

    this.parts.layer.hidden = false;

    // `scroll` is the safety net for sizes that changed without a resize. `pointerenter` and `focusin` catch content
    // that overflows inside a fixed-size child (a widget root with `height: 100%`), where no observer fires.
    this.host.addEventListener('scroll', mark, options);
    this.host.addEventListener('pointerenter', mark, options);
    this.host.addEventListener('focusin', mark, options);
    this.parts.slot.addEventListener(
      'slotchange',
      () => {
        this.watchChildren();
        this.mark();
      },
      {signal: this.abort.signal},
    );
    wireScrollbarPointer(this, this.abort.signal);
    this.watchChildren();
    this.mark();
  }

  // The host's direct children are the only observed boxes besides the host: no MutationObserver.
  private watchChildren(): void {
    this.scheduler.watch(this, [this.host, ...Array.from(this.host.children)]);
  }

  private restoreOverscroll(): void {
    if (this.savedOverscroll === '') {
      this.host.style.removeProperty(OVERSCROLL_PROPERTY);
    } else {
      this.host.style.setProperty(OVERSCROLL_PROPERTY, this.savedOverscroll);
    }
  }

  /** Applies a value only when it differs from the last one written, so a quiet frame writes nothing. */
  private put(key: string, value: string, apply: (value: string) => void): void {
    if (this.written.get(key) === value) {
      return;
    }

    this.written.set(key, value);
    apply(value);
  }

  private putFlag(key: string, on: boolean, apply: (on: boolean) => void): void {
    this.put(key, String(on), (value) => apply(value === 'true'));
  }

  /** The write phase: thumb sizes, transforms and the layer's custom properties. Nothing is read here. */
  private write(reading: Reading, base: {inline: number; block: number}): void {
    const {layer, bar, thumb, corner} = this.parts;
    const showY = isAxisVisible(reading.overflowY, reading.clientHeight, reading.scrollHeight);
    const showX = isAxisVisible(reading.overflowX, reading.clientWidth, reading.scrollWidth);
    const geometryY = thumbGeometry({
      client: reading.clientHeight,
      scrollSize: reading.scrollHeight,
      position: reading.scrollTop,
      track: reading.clientHeight - (showX ? reading.size : 0),
      minThumb: reading.minThumb,
    });
    const geometryX = thumbGeometry({
      client: reading.clientWidth,
      scrollSize: reading.scrollWidth,
      position: scrollPosition(reading.scrollLeft),
      track: reading.clientWidth - (showY ? reading.size : 0),
      minThumb: reading.minThumb,
    });
    const block = stickyInsets(reading.paddingBlockStart, base.block);
    const inline = stickyInsets(reading.paddingInlineStart, base.inline, reading.rtl);
    const variable = (name: string) => (value: string): void => layer.style.setProperty(name, value);

    this.geometries = {x: geometryX, y: geometryY};
    this.isRtl = reading.rtl;

    this.put('w', px(reading.clientWidth), variable('--_mndw-sb-w'));
    this.put('h', px(reading.clientHeight), variable('--_mndw-sb-h'));
    this.put('pt', px(block.inset), variable('--_mndw-sb-pt'));
    this.put('pi', px(inline.inset), variable('--_mndw-sb-pi'));
    this.put('ty', px(block.translate), variable('--_mndw-sb-ty'));
    this.put('tx', px(inline.translate), variable('--_mndw-sb-tx'));
    this.putFlag(
      'y',
      showY,
      (on) => {
        bar.y.hidden = !on;

        layer.toggleAttribute('data-y', on);
      },
    );
    this.putFlag(
      'x',
      showX,
      (on) => {
        bar.x.hidden = !on;

        layer.toggleAttribute('data-x', on);
      },
    );
    this.putFlag(
      'corner',
      showX && showY,
      (on) => {
        corner.hidden = !on;
      },
    );

    if (showY) {
      this.put(
        'ylen',
        px(geometryY.length),
        (value) => {
          thumb.y.style.blockSize = value;
        },
      );
      this.put(
        'yoff',
        px(geometryY.offset),
        (value) => {
          thumb.y.style.transform = `translateY(${value})`;
        },
      );
    }

    if (showX) {
      this.put(
        'xlen',
        px(geometryX.length),
        (value) => {
          thumb.x.style.inlineSize = value;
        },
      );
      this.put(
        'xoff',
        px(reading.rtl ? -geometryX.offset : geometryX.offset),
        (value) => {
          thumb.x.style.transform = `translateX(${value})`;
        },
      );
    }
  }
}

// Every method is a no-op once the instance is detached, so a stale handle cannot write to a host it no longer owns.
const handleFor = (host: HTMLElement, instance: ScrollbarInstance): ScrollbarHandle => {
  const live = (): boolean => active.get(host) === instance;

  return {
    detach: () => {
      if (live()) {
        active.delete(host);
        instance.stop();
      }
    },
    setOverscroll: (overscroll) => {
      if (live()) {
        instance.setOverscroll(overscroll);
      }
    },
    refresh: () => {
      if (live()) {
        instance.mark();
      }
    },
  };
};

/**
 * Starts drawing the bar on `host`. Returns `null` when the element cannot host a shadow root (see
 * {@link ensureScrollbarParts}). Use one attachment per element: activating an element that is already active only
 * updates its overscroll, and a second attach without options resets that to `auto`.
 */
export const activateScrollbar = (
  host: HTMLElement,
  options: ScrollbarOptions = {},
  scheduler: ScrollbarScheduler = sharedScrollbarScheduler(),
): ScrollbarHandle | null => {
  const overscroll = options.overscroll ?? 'auto';
  const existing = active.get(host);

  if (existing) {
    existing.setOverscroll(overscroll);

    return handleFor(host, existing);
  }

  const parts = ensureScrollbarParts(host);

  if (!parts) {
    return null;
  }

  const instance = new ScrollbarInstance(host, parts, scheduler, overscroll);

  active.set(host, instance);

  return handleFor(host, instance);
};

/** Whether the core currently draws a bar on `host`. */
export const isScrollbarActive = (host: Element): boolean => active.has(host);
