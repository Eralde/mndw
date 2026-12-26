/**
 * Throwaway prototype of the one-scrollbar core, kept as an e2e fixture for `scroll-prototype.spec.ts`; it is not
 * shipped.
 *
 * The scroller `S` scrolls itself with its native bar hidden (`scrollbar-width: none`). Its shadow root holds a
 * `position: sticky` layer with a drawn vertical bar, a horizontal bar and the corner. Two entries share the core:
 * `attachScrollbar(el)` for an existing element and `<proto-scroll-area>`.
 */
/* eslint id-blacklist: 0, max-lines-per-function: 0 -- `x` is the horizontal axis name; scenarios are long */
import '@mndw/sdk/tokens.css';

export type Entry = 'attach' | 'element' | 'none';

export interface MountOptions {
  style?: string;
  html?: string;
  attrs?: Record<string, string>;
}

export interface Stats {
  flushes: number;
  reads: number;
  writes: number;
  maxBatch: number;
  /** Reads that ran after the first write of the same flush. Must stay 0. */
  violations: number;
}

export interface WidgetTileResult {
  bodyId: string;
  mountAttachShadowOk: boolean;
  slottedTextRendered: boolean;
  rootHeight: number;
  bodyClientHeight: number;
}

export interface ScrollProtoApi {
  mount: (entry: Entry, options?: MountOptions) => string;
  mountWidgetTile: () => WidgetTileResult;
  /** Attaches to an element that already owns a closed shadow root; returns whether the core attached. */
  attachToForeignRoot: () => boolean;
  /** Offset of a sticky box with inset 0 from the scrollport edge in a padded scroller, per engine. */
  stickyBase: {inline: number; block: number};
  isAttached: (id: string) => boolean;
  passes: (id: string) => number;
  settle: () => Promise<void>;
  stats: Stats;
  /** Padded-host probe: turns the padding compensation off to show whether sticky needs it. */
  options: {compensatePadding: boolean};
}

declare global {
  interface Window {
    __scrollProto: ScrollProtoApi;
  }
}

const OVERFLOW_TOLERANCE_PX = 1;
const SETTLE_FRAMES = 3;

/* ---------------------------------------------------------------- geometry (pure) */

const clamp = (value: number, minimum: number, maximum: number): number => {
  return Math.min(maximum, Math.max(minimum, value));
};

interface AxisMetrics {
  client: number;
  scrollSize: number;
  /** Distance from the scroll start, normalized to be non-negative (RTL `scrollLeft` is negative). */
  position: number;
  track: number;
  minThumb: number;
}

interface ThumbGeometry {
  max: number;
  length: number;
  travel: number;
  offset: number;
}

const thumbGeometry = (metrics: AxisMetrics): ThumbGeometry => {
  const max = Math.max(0, metrics.scrollSize - metrics.client);
  const natural = metrics.scrollSize > 0 ? metrics.track * metrics.client / metrics.scrollSize : metrics.track;
  const length = Math.min(metrics.track, Math.max(Math.min(metrics.minThumb, metrics.track), natural));
  const travel = Math.max(0, metrics.track - length);
  // Clamped: rubber-band overscroll reports positions outside 0..max.
  const offset = max > OVERFLOW_TOLERANCE_PX ? travel * clamp(metrics.position, 0, max) / max : 0;

  return {max, length, travel, offset};
};

/* ---------------------------------------------------------------- styles */

const CORE_CSS = `
  :host {
    scrollbar-width: none;
    --mndw-scrollbar-gutter: var(--mndw-scrollbar-size);
  }

  /* The layer is a zero-size sticky box. It rests at the content corner (inside the host padding), so a static
     translate of minus the padding (--mndw-sb-tx/-ty) brings it to the scrollport corner. Two earlier runs both
     landed one padding off in all three engines, with margins and then with an inset of the padding: the engines
     measure sticky insets from the scroll container's content box, so the inset must be 0 there (see
     measureStickyBase, which checks it per engine instead of assuming it). */
  .layer {
    position: sticky;
    inset-block-start: var(--mndw-sb-pt, 0px);
    inset-inline-start: var(--mndw-sb-pi, 0px);
    translate: var(--mndw-sb-tx, 0px) var(--mndw-sb-ty, 0px);
    z-index: 2;
    inline-size: 0;
    block-size: 0;
    overflow-anchor: none;
    pointer-events: none;
  }

  .layer[hidden] {
    display: none;
  }

  .bar,
  .corner {
    position: absolute;
    box-sizing: border-box;
    pointer-events: auto;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .bar[hidden],
  .corner[hidden] {
    display: none;
  }

  .bar-y {
    inset-block-start: 0;
    inset-inline-start: calc(var(--mndw-sb-w, 0px) - var(--mndw-scrollbar-size));
    inline-size: var(--mndw-scrollbar-size);
    block-size: var(--mndw-sb-h, 0px);
  }

  .layer[data-x] .bar-y {
    block-size: calc(var(--mndw-sb-h, 0px) - var(--mndw-scrollbar-size));
  }

  .bar-x {
    inset-block-start: calc(var(--mndw-sb-h, 0px) - var(--mndw-scrollbar-size));
    inset-inline-start: 0;
    block-size: var(--mndw-scrollbar-size);
    inline-size: var(--mndw-sb-w, 0px);
  }

  .layer[data-y] .bar-x {
    inline-size: calc(var(--mndw-sb-w, 0px) - var(--mndw-scrollbar-size));
  }

  .corner {
    inset-block-start: calc(var(--mndw-sb-h, 0px) - var(--mndw-scrollbar-size));
    inset-inline-start: calc(var(--mndw-sb-w, 0px) - var(--mndw-scrollbar-size));
    inline-size: var(--mndw-scrollbar-size);
    block-size: var(--mndw-scrollbar-size);
    background: var(--mndw-scrollbar-track);
  }

  .track {
    inline-size: 100%;
    block-size: 100%;
    border-radius: var(--mndw-scrollbar-radius);
    background: var(--mndw-scrollbar-track);
  }

  .thumb {
    box-sizing: border-box;
    border: var(--mndw-focus-w) solid var(--mndw-scrollbar-track);
    border-radius: var(--mndw-scrollbar-radius);
    background: var(--mndw-scrollbar-thumb);
    will-change: transform;
    transition: scale 120ms;
  }

  .bar-y .thumb {
    inline-size: 100%;
    block-size: 0;
    scale: 0.7 1;
  }

  .bar-x .thumb {
    block-size: 100%;
    inline-size: 0;
    scale: 1 0.7;
  }

  .thumb:hover,
  .layer[data-dragging] .thumb {
    scale: 1;
    background: var(--mndw-scrollbar-thumb-hover);
  }

  .probe {
    position: absolute;
    visibility: hidden;
    pointer-events: none;
    inline-size: var(--mndw-scrollbar-size);
    block-size: var(--mndw-scrollbar-thumb-min-size);
  }

  @media (hover: none) and (pointer: coarse), (forced-colors: active) {
    :host {
      scrollbar-width: auto;
      --mndw-scrollbar-gutter: 0px;
    }

    .layer {
      display: none;
    }
  }

  @media print {
    .layer {
      display: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .thumb {
      transition: none;
    }
  }
`;

// !important in a :host rule beats the page's normal declarations (the inner context wins for important ones).
const ELEMENT_CSS = `
  :host {
    display: block !important;
    overflow-y: auto;
  }

  :host([axis='both']) {
    overflow: auto;
  }
`;

const LAYER_HTML = `
  <div class="layer" aria-hidden="true">
    <div class="bar bar-y" part="scrollbar" data-axis="y" hidden>
      <div class="track" part="track"><div class="thumb" part="thumb"></div></div>
    </div>
    <div class="bar bar-x" part="scrollbar" data-axis="x" hidden>
      <div class="track" part="track"><div class="thumb" part="thumb"></div></div>
    </div>
    <div class="corner" hidden></div>
    <div class="probe"></div>
  </div>
  <slot></slot>
`;

const coreSheet = new CSSStyleSheet();
const elementSheet = new CSSStyleSheet();

coreSheet.replaceSync(CORE_CSS);
elementSheet.replaceSync(ELEMENT_CSS);

/* ---------------------------------------------------------------- instances */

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

interface Parts {
  root: ShadowRoot;
  layer: HTMLElement;
  barY: HTMLElement;
  barX: HTMLElement;
  trackY: HTMLElement;
  trackX: HTMLElement;
  thumbY: HTMLElement;
  thumbX: HTMLElement;
  corner: HTMLElement;
  probe: HTMLElement;
  slot: HTMLSlotElement;
}

type Axis = 'x' | 'y';

interface Drag {
  axis: Axis;
  pointerId: number;
  origin: number;
  position: number;
}

interface Instance extends Parts {
  host: HTMLElement;
  abort: AbortController;
  observed: Element[];
  written: Map<string, string>;
  geometry: Record<Axis, ThumbGeometry>;
  rtl: boolean;
  drag: Drag | null;
  passes: number;
}

const stats: Stats = {flushes: 0, reads: 0, writes: 0, maxBatch: 0, violations: 0};
const tuning = {compensatePadding: true};

const STICKY_PROBE_PADDING_PX = 16;

/**
 * How far, with inset 0, a sticky box pins from the scrollport edge: the scroll container's padding where the engine
 * measures from the content box, 0 where it measures from the scrollport. Measured once with a throwaway scroller,
 * because both readings are plausible and two earlier runs contradicted the one first assumed.
 */
const measureStickyBase = (): {inline: number; block: number} => {
  const scroller = document.createElement('div');

  scroller.style.cssText = 'position: fixed; inset: 0 auto auto 0; box-sizing: border-box; inline-size: 100px; '
    + `block-size: 100px; overflow: auto; visibility: hidden; padding: ${STICKY_PROBE_PADDING_PX}px;`;
  scroller.innerHTML = '<div style="position: sticky; inset: 0 auto auto 0; inline-size: 0; block-size: 0"></div>'
    + '<div style="inline-size: 400px; block-size: 400px"></div>';

  document.body.append(scroller);

  scroller.scrollTop = 50;
  scroller.scrollLeft = 50;

  const sticky = scroller.firstElementChild?.getBoundingClientRect() ?? new DOMRect();
  const frame = scroller.getBoundingClientRect();
  const base = {inline: Math.round(sticky.left - frame.left), block: Math.round(sticky.top - frame.top)};

  scroller.remove();

  return base;
};

const stickyBase = measureStickyBase();
const built = new WeakMap<Element, Parts>();
const active = new Map<Element, Instance>();
const owners = new Map<Element, Set<Instance>>();
const dirty = new Set<Instance>();
let frame = 0;
let writing = false;

const need = <T>(value: T | null | undefined, what: string): T => {
  if (value === null || value === undefined) {
    throw new Error(`scroll prototype: ${what} is missing`);
  }

  return value;
};

const px = (value: number): string => `${Math.round(value * 100) / 100}px`;

/** The read phase: every layout and style read of one instance. No writes happen here. */
const read = (instance: Instance): Reading => {
  if (writing) {
    stats.violations++;
  }

  stats.reads++;
  instance.passes++;

  const {host} = instance;
  const style = getComputedStyle(host);
  const rtl = style.direction === 'rtl';
  const probe = instance.probe.getBoundingClientRect();

  return {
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
};

/** Applies a value only when it differs from the last one written, so a quiet frame writes nothing. */
const put = (instance: Instance, key: string, value: string, apply: (value: string) => void): void => {
  if (instance.written.get(key) === value) {
    return;
  }

  instance.written.set(key, value);
  stats.writes++;
  apply(value);
};

const isDrawn = (overflow: string): boolean => overflow === 'auto' || overflow === 'scroll';

/** The write phase: thumb sizes, transforms and the few layer variables. Nothing is read here. */
const write = (instance: Instance, reading: Reading): void => {
  const {layer, barY, barX, thumbY, thumbX, corner} = instance;
  const maxY = Math.max(0, reading.scrollHeight - reading.clientHeight);
  const maxX = Math.max(0, reading.scrollWidth - reading.clientWidth);
  const showY = isDrawn(reading.overflowY) && reading.clientHeight > 0
    && (reading.overflowY === 'scroll' || maxY > OVERFLOW_TOLERANCE_PX);
  const showX = isDrawn(reading.overflowX) && reading.clientWidth > 0
    && (reading.overflowX === 'scroll' || maxX > OVERFLOW_TOLERANCE_PX);
  const trackY = reading.clientHeight - (showX ? reading.size : 0);
  const trackX = reading.clientWidth - (showY ? reading.size : 0);
  const geometryY = thumbGeometry({
    client: reading.clientHeight,
    scrollSize: reading.scrollHeight,
    position: reading.scrollTop,
    track: trackY,
    minThumb: reading.minThumb,
  });
  const geometryX = thumbGeometry({
    client: reading.clientWidth,
    scrollSize: reading.scrollWidth,
    position: Math.abs(reading.scrollLeft),
    track: trackX,
    minThumb: reading.minThumb,
  });

  instance.geometry = {y: geometryY, x: geometryX};
  instance.rtl = reading.rtl;

  put(instance, 'w', px(reading.clientWidth), (value) => layer.style.setProperty('--mndw-sb-w', value));
  put(instance, 'h', px(reading.clientHeight), (value) => layer.style.setProperty('--mndw-sb-h', value));

  // The layer rests at the content corner, so a translate of minus the padding puts it on the scrollport corner. The
  // sticky inset is what the engine does not already add: the padding where insets count from the scrollport, 0
  // where they count from the content box.
  const padBlock = tuning.compensatePadding ? reading.paddingBlockStart : 0;
  const padInline = tuning.compensatePadding ? reading.paddingInlineStart : 0;

  put(
    instance,
    'pt',
    px(Math.max(0, padBlock - stickyBase.block)),
    (value) => layer.style.setProperty('--mndw-sb-pt', value),
  );
  put(
    instance,
    'pi',
    px(Math.max(0, padInline - stickyBase.inline)),
    (value) => layer.style.setProperty('--mndw-sb-pi', value),
  );
  put(instance, 'ty', px(-padBlock), (value) => layer.style.setProperty('--mndw-sb-ty', value));
  // The inline start is the left edge in LTR and the right edge in RTL, so the physical translate flips with it.
  put(
    instance,
    'tx',
    px((reading.rtl ? 1 : -1) * padInline),
    (value) => layer.style.setProperty('--mndw-sb-tx', value),
  );
  put(
    instance,
    'y',
    String(showY),
    (value) => {
      barY.hidden = value !== 'true';

      layer.toggleAttribute('data-y', value === 'true');
    },
  );
  put(
    instance,
    'x',
    String(showX),
    (value) => {
      barX.hidden = value !== 'true';

      layer.toggleAttribute('data-x', value === 'true');
    },
  );
  put(
    instance,
    'corner',
    String(showX && showY),
    (value) => {
      corner.hidden = value !== 'true';
    },
  );

  if (showY) {
    put(
      instance,
      'ylen',
      px(geometryY.length),
      (value) => {
        thumbY.style.blockSize = value;
      },
    );
    put(
      instance,
      'yoff',
      px(geometryY.offset),
      (value) => {
        thumbY.style.transform = `translateY(${value})`;
      },
    );
  }

  if (showX) {
    const signed = reading.rtl ? -geometryX.offset : geometryX.offset;

    put(
      instance,
      'xlen',
      px(geometryX.length),
      (value) => {
        thumbX.style.inlineSize = value;
      },
    );
    put(
      instance,
      'xoff',
      px(signed),
      (value) => {
        thumbX.style.transform = `translateX(${value})`;
      },
    );
  }
};

/** One flush for every dirty instance: all reads first, then all writes. */
const flush = (): void => {
  const batch = [...dirty];

  dirty.clear();

  if (batch.length === 0) {
    return;
  }

  stats.flushes++;
  stats.maxBatch = Math.max(stats.maxBatch, batch.length);
  writing = false;

  const readings = batch.map(read);

  writing = true;

  batch.forEach((instance, index) => write(instance, need(readings[index], 'reading')));

  writing = false;
};

const schedule = (instance: Instance): void => {
  dirty.add(instance);

  if (frame === 0) {
    frame = requestAnimationFrame(() => {
      frame = 0;

      flush();
    });
  }
};

// One observer for every instance. Layout is clean inside its callback, so it flushes there instead of waiting
// a frame; the writes touch only the bar layer, which no observed box depends on.
const resizeObserver = new ResizeObserver((entries) => {
  for (const entry of entries) {
    owners.get(entry.target)?.forEach((instance) => dirty.add(instance));
  }

  flush();
});

const observe = (instance: Instance, element: Element): void => {
  const set = owners.get(element) ?? new Set<Instance>();

  set.add(instance);
  owners.set(element, set);
  instance.observed.push(element);
  resizeObserver.observe(element);
};

const unobserveAll = (instance: Instance): void => {
  for (const element of instance.observed) {
    const set = owners.get(element);

    set?.delete(instance);

    if (set?.size === 0) {
      owners.delete(element);
      resizeObserver.unobserve(element);
    }
  }

  instance.observed = [];
};

// The host's direct children are the only observed boxes besides the host, re-collected on slotchange.
const collect = (instance: Instance): void => {
  unobserveAll(instance);
  observe(instance, instance.host);

  for (const child of instance.slot.assignedElements()) {
    observe(instance, child);
  }
};

/* ---------------------------------------------------------------- pointer input */

const endDrag = (instance: Instance, event: PointerEvent): void => {
  if (instance.drag?.pointerId !== event.pointerId) {
    return;
  }

  instance.drag = null;
  delete instance.layer.dataset.dragging;
};

const wireThumb = (instance: Instance, axis: Axis, signal: AbortSignal): void => {
  const thumb = axis === 'y' ? instance.thumbY : instance.thumbX;
  const options = {signal};

  thumb.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0) {
        return;
      }

      thumb.setPointerCapture(event.pointerId);
      event.preventDefault();

      instance.drag = {
        axis,
        pointerId: event.pointerId,
        origin: axis === 'y' ? event.clientY : event.clientX,
        position: axis === 'y' ? instance.host.scrollTop : Math.abs(instance.host.scrollLeft),
      };
      instance.layer.dataset.dragging = axis;
    },
    options,
  );
  thumb.addEventListener(
    'pointermove',
    (event) => {
      const {drag} = instance;

      if (drag?.pointerId !== event.pointerId) {
        return;
      }

      const {max, travel} = instance.geometry[axis];

      if (travel <= 0) {
        return;
      }

      const flip = axis === 'x' && instance.rtl;
      const delta = ((axis === 'y' ? event.clientY : event.clientX) - drag.origin) * (flip ? -1 : 1);
      const position = clamp(drag.position + delta * max / travel, 0, max);

      if (axis === 'y') {
        instance.host.scrollTop = position;
      } else {
        instance.host.scrollLeft = instance.rtl ? -position : position;
      }
    },
    options,
  );
  thumb.addEventListener('pointerup', (event) => endDrag(instance, event), options);
  thumb.addEventListener('pointercancel', (event) => endDrag(instance, event), options);
  thumb.addEventListener('lostpointercapture', (event) => endDrag(instance, event), options);
};

/** Track click for the mouse only: jump so the thumb centers on the pointer. Touch and pen only drag the thumb. */
const wireTrack = (instance: Instance, axis: Axis, signal: AbortSignal): void => {
  const bar = axis === 'y' ? instance.barY : instance.barX;
  const track = axis === 'y' ? instance.trackY : instance.trackX;

  bar.addEventListener(
    'pointerdown',
    (event) => {
      if (event.target !== track || event.pointerType !== 'mouse' || event.button !== 0) {
        return;
      }

      event.preventDefault();

      const {max, travel, length} = instance.geometry[axis];

      if (travel <= 0) {
        return;
      }

      const rect = track.getBoundingClientRect();
      const along = axis === 'y'
        ? event.clientY - rect.top
        : instance.rtl
        ? rect.right - event.clientX
        : event.clientX - rect.left;
      const position = clamp(along - length / 2, 0, travel) * max / travel;

      if (axis === 'y') {
        instance.host.scrollTop = position;
      } else {
        instance.host.scrollLeft = instance.rtl ? -position : position;
      }
    },
    {signal},
  );
};

/* ---------------------------------------------------------------- entries */

const buildParts = (root: ShadowRoot, sheets: CSSStyleSheet[]): Parts => {
  root.adoptedStyleSheets = sheets;
  root.innerHTML = LAYER_HTML;

  const query = (selector: string): HTMLElement => need(root.querySelector<HTMLElement>(selector), selector);
  const barY = query('.bar-y');
  const barX = query('.bar-x');

  return {
    root,
    layer: query('.layer'),
    barY,
    barX,
    trackY: need(barY.querySelector<HTMLElement>('.track'), 'track y'),
    trackX: need(barX.querySelector<HTMLElement>('.track'), 'track x'),
    thumbY: need(barY.querySelector<HTMLElement>('.thumb'), 'thumb y'),
    thumbX: need(barX.querySelector<HTMLElement>('.thumb'), 'thumb x'),
    corner: query('.corner'),
    probe: query('.probe'),
    slot: need(root.querySelector('slot'), 'slot'),
  };
};

const deactivate = (instance: Instance): void => {
  if (active.get(instance.host) !== instance) {
    return;
  }

  instance.abort.abort();
  unobserveAll(instance);
  dirty.delete(instance);
  active.delete(instance.host);
  instance.written.clear();

  instance.layer.hidden = true;
};

const activate = (host: HTMLElement, parts: Parts): () => void => {
  const existing = active.get(host);

  if (existing) {
    return () => deactivate(existing);
  }

  const abort = new AbortController();
  const instance: Instance = {
    ...parts,
    host,
    abort,
    observed: [],
    written: new Map(),
    geometry: {
      x: {max: 0, length: 0, travel: 0, offset: 0},
      y: {max: 0, length: 0, travel: 0, offset: 0},
    },
    rtl: false,
    drag: null,
    passes: 0,
  };
  const options = {signal: abort.signal, passive: true};
  const mark = (): void => schedule(instance);

  active.set(host, instance);

  parts.layer.hidden = false;

  // scroll is the safety net for sizes that changed without a resize; the other three catch content that grows
  // inside a fixed-size child, where no observer fires.
  host.addEventListener('scroll', mark, options);
  host.addEventListener('pointerenter', mark, options);
  host.addEventListener('focusin', mark, options);
  parts.slot.addEventListener(
    'slotchange',
    () => {
      collect(instance);
      schedule(instance);
    },
    {signal: abort.signal},
  );
  wireThumb(instance, 'y', abort.signal);
  wireThumb(instance, 'x', abort.signal);
  wireTrack(instance, 'y', abort.signal);
  wireTrack(instance, 'x', abort.signal);
  collect(instance);
  schedule(instance);

  return () => deactivate(instance);
};

/** Entry for an existing element. A shadow root cannot be removed, so the root is kept and reused on re-attach. */
export const attachScrollbar = (host: HTMLElement): () => void => {
  let parts = built.get(host);

  if (!parts) {
    let root: ShadowRoot;

    try {
      root = host.attachShadow({mode: 'open'});
    } catch {
      // A foreign shadow root (or an element that cannot host one): stay out of the way.
      return () => undefined;
    }

    parts = buildParts(root, [coreSheet]);

    built.set(host, parts);
  }

  return activate(host, parts);
};

class ProtoScrollArea extends HTMLElement {
  private detach: (() => void) | null = null;

  constructor() {
    super();
    built.set(this, buildParts(this.attachShadow({mode: 'open'}), [coreSheet, elementSheet]));
  }

  public connectedCallback(): void {
    this.detach = attachScrollbar(this);
  }

  public disconnectedCallback(): void {
    this.detach?.();

    this.detach = null;
  }
}

customElements.define('proto-scroll-area', ProtoScrollArea);

/* ---------------------------------------------------------------- scenarios for the spec and the eye */

const stage = need(document.querySelector<HTMLElement>('#stage'), '#stage');
let counter = 0;

const create = (entry: Entry, options: MountOptions): HTMLElement => {
  const host = document.createElement(entry === 'element' ? 'proto-scroll-area' : 'div');

  counter++;
  host.id = `host-${counter}`;
  host.style.cssText = options.style ?? '';
  host.innerHTML = options.html ?? '';

  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    host.setAttribute(name, value);
  }

  return host;
};

const mount = (entry: Entry, options: MountOptions = {}): string => {
  const host = create(entry, options);

  stage.append(host);

  if (entry === 'attach') {
    attachScrollbar(host);
  }

  return host.id;
};

// A tile body as the host will build it: the body gets the bar, the widget mounts into a plain child.
const mountWidgetTile = (): WidgetTileResult => {
  const body = create(
    'none',
    {
      style: 'inline-size: 200px; block-size: 120px; overflow-y: auto;',
      html: '<div class="mount" style="block-size: 100%"><span slot="title">Widget title</span></div>',
    },
  );

  stage.append(body);
  attachScrollbar(body);

  const mountChild = need(body.querySelector<HTMLElement>('.mount'), '.mount');
  let mountAttachShadowOk = true;
  let shadow: ShadowRoot | null = null;

  try {
    shadow = mountChild.attachShadow({mode: 'open'});
  } catch {
    mountAttachShadowOk = false;
  }

  const widgetRoot = document.createElement('div');

  widgetRoot.id = 'widget-root';
  widgetRoot.style.cssText = 'block-size: 100%; background: #efe';
  widgetRoot.innerHTML = '<slot name="title"></slot><div style="block-size: 400px">long content</div>';

  shadow?.append(widgetRoot);

  const slotted = shadow?.querySelector('slot')?.assignedElements()[0];

  return {
    bodyId: body.id,
    mountAttachShadowOk,
    slottedTextRendered: slotted !== undefined && slotted.getBoundingClientRect().height > 0,
    rootHeight: widgetRoot.getBoundingClientRect().height,
    bodyClientHeight: body.clientHeight,
  };
};

const attachToForeignRoot = (): boolean => {
  const host = document.createElement('div');

  host.attachShadow({mode: 'closed'});
  stage.append(host);
  attachScrollbar(host);

  return active.has(host);
};

const settle = async (): Promise<void> => {
  for (let index = 0; index < SETTLE_FRAMES; index++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
};

window.__scrollProto = {
  mount,
  mountWidgetTile,
  attachToForeignRoot,
  isAttached: (id) => active.has(need(document.getElementById(id), id)),
  passes: (id) => active.get(need(document.getElementById(id), id))?.passes ?? 0,
  settle,
  stats,
  options: tuning,
  stickyBase,
};

/* ---------------------------------------------------------------- what the owner looks at */

const BIG = '<div class="gallery-big"></div>';
const gallery = need(document.querySelector<HTMLElement>('#gallery'), '#gallery');

const showcase = (entry: Entry, label: string, attrs: Record<string, string>, style = ''): void => {
  const host = create(entry, {html: `<p>${label}</p>${BIG}`, attrs: {class: 'gallery-box', ...attrs}, style});

  gallery.append(host);

  if (entry === 'attach') {
    attachScrollbar(host);
  }
};

showcase('attach', 'attach, LTR', {tabindex: '0'});
showcase('attach', 'attach, RTL', {tabindex: '0', dir: 'rtl'});
showcase('element', 'element, both axes', {tabindex: '0', axis: 'both'});
showcase(
  'attach',
  'attach, padding 1rem + gutter',
  {tabindex: '0'},
  'padding: 1rem; padding-inline-end: calc(1rem + var(--mndw-scrollbar-gutter, 0px))',
);

// The tiles scenario: N tiles with a live widget each (a clock that changes every second and a list that overflows its
// fixed-height root), the case a real dashboard produces.
const tileCount = Number(new URLSearchParams(location.search).get('tiles') ?? 0);

if (tileCount > 0) {
  const grid = need(document.querySelector<HTMLElement>('#tiles'), '#tiles');
  const clocks: HTMLElement[] = [];

  for (let index = 0; index < tileCount; index++) {
    const tile = document.createElement('div');
    const items = Array.from({length: 24}, (_value, item) => `<li>Tile ${index + 1}, line ${item + 1}</li>`).join('');

    tile.className = 'tile';
    tile.innerHTML = `<div class="mount"><div class="widget"><b class="clock"></b><ul>${items}</ul></div></div>`;

    grid.append(tile);
    clocks.push(need(tile.querySelector<HTMLElement>('.clock'), '.clock'));
    attachScrollbar(tile);
  }

  setInterval(
    () => {
      const now = new Date().toLocaleTimeString();

      for (const clock of clocks) {
        clock.textContent = now;
      }
    },
    1000,
  );
}

const hud = need(document.querySelector<HTMLElement>('#hud'), '#hud');

setInterval(
  () => {
    hud.textContent = `instances ${active.size} | flushes ${stats.flushes} | reads ${stats.reads} `
      + `| writes ${stats.writes} | max batch ${stats.maxBatch} | read-after-write ${stats.violations}`;
  },
  250,
);

document.documentElement.dataset.ready = 'true';
