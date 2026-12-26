/**
 * One bar instance as the scheduler sees it. `measure` is the read phase: it reads layout and style and returns the
 * write phase as a closure. The scheduler runs every `measure` before any returned closure, so no instance writes
 * before another has read.
 */
export interface ScrollbarClient {
  measure: () => () => void;
}

export interface SchedulerDeps {
  requestFrame?: (callback: () => void) => number;
  cancelFrame?: (handle: number) => void;
  createResizeObserver?: (callback: ResizeObserverCallback) => ResizeObserver;
}

/**
 * The shared observer and frame for every bar in the document, so 30 tiles cost one `ResizeObserver` and one
 * `requestAnimationFrame` per frame, and never read after another instance's write.
 */
export class ScrollbarScheduler {
  private readonly dirty = new Set<ScrollbarClient>();
  private readonly owners = new Map<Element, Set<ScrollbarClient>>();
  private readonly watched = new Map<ScrollbarClient, Element[]>();
  private readonly requestFrame: (callback: () => void) => number;
  private readonly cancelFrame: (handle: number) => void;
  private readonly createResizeObserver: (callback: ResizeObserverCallback) => ResizeObserver;
  private observer: ResizeObserver | null = null;
  private frame = 0;

  constructor(deps: SchedulerDeps = {}) {
    this.requestFrame = deps.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.cancelFrame = deps.cancelFrame ?? ((handle) => cancelAnimationFrame(handle));
    this.createResizeObserver = deps.createResizeObserver ?? ((callback) => new ResizeObserver(callback));
  }

  /** Replaces the elements whose size changes mark `client` dirty. */
  public watch(client: ScrollbarClient, elements: readonly Element[]): void {
    this.forget(client);
    this.watched.set(client, [...elements]);

    for (const element of elements) {
      const owners = this.owners.get(element) ?? new Set<ScrollbarClient>();

      owners.add(client);
      this.owners.set(element, owners);
      this.resizeObserver().observe(element);
    }
  }

  public unwatch(client: ScrollbarClient): void {
    this.forget(client);
    this.dirty.delete(client);

    if (this.dirty.size === 0 && this.frame !== 0) {
      this.cancelFrame(this.frame);

      this.frame = 0;
    }
  }

  private forget(client: ScrollbarClient): void {
    for (const element of this.watched.get(client) ?? []) {
      const owners = this.owners.get(element);

      owners?.delete(client);

      if (owners?.size === 0) {
        this.owners.delete(element);
        this.observer?.unobserve(element);
      }
    }

    this.watched.delete(client);
  }

  /** Marks `client` for the next frame. Scroll, pointer-enter and focus go through here. */
  public mark(client: ScrollbarClient): void {
    this.dirty.add(client);

    if (this.frame === 0) {
      this.frame = this.requestFrame(() => {
        this.frame = 0;

        this.flush();
      });
    }
  }

  /** All reads of the dirty clients, then all their writes. */
  public flush(): void {
    const batch = [...this.dirty];

    this.dirty.clear();

    const writes = batch.map((client) => client.measure());

    for (const write of writes) {
      write();
    }
  }

  private resizeObserver(): ResizeObserver {
    // Layout is clean inside the callback, and the writes touch only the bar layer, which no observed box depends
    // on, so it flushes there instead of waiting a frame: a resize never shows a stale thumb.
    this.observer ??= this.createResizeObserver((entries) => {
      for (const entry of entries) {
        this.owners.get(entry.target)?.forEach((client) => this.dirty.add(client));
      }

      this.flush();
    });

    return this.observer;
  }
}

let shared: ScrollbarScheduler | null = null;

export const sharedScrollbarScheduler = (): ScrollbarScheduler => {
  shared ??= new ScrollbarScheduler();

  return shared;
};
