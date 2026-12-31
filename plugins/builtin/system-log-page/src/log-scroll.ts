export const NEAR_BOTTOM_PX = 32;

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly clientHeight: number;
  readonly scrollHeight: number;
}

export function readScrollMetrics(viewport: HTMLElement): ScrollMetrics {
  return {
    scrollTop: viewport.scrollTop,
    clientHeight: viewport.clientHeight,
    scrollHeight: viewport.scrollHeight,
  };
}

export function isNearBottom(metrics: ScrollMetrics, threshold = NEAR_BOTTOM_PX): boolean {
  return metrics.scrollTop + metrics.clientHeight >= metrics.scrollHeight - threshold;
}

/**
 * Keeps the log at its end while the reader is there, and keeps its hands off the log while a finger is on it: a
 * `scrollTo` during a touch drag takes the log from under the finger, and Safari on an iPhone drops the gesture.
 * Lines that arrive meanwhile are shown, but the move to the end waits for the finger to lift. A mouse, a wheel and
 * the keyboard never set `touching`, so they keep following at once.
 */
export class LogFollower {
  private following = true;
  private touching = false;
  // Set once a move to the end was put off for a touch. From then on the log grows under the finger, so the distance
  // from the end can no longer be read from the log's own height; `heldEndTop` is where its end was.
  private held = false;
  private heldEndTop = 0;

  constructor(private readonly viewport: () => HTMLElement | undefined) {}

  /** Call before a batch of lines is merged: the reader's position is read from the log as it is now. */
  public beforeMerge(): void {
    if (this.held) {
      return;
    }

    const viewport = this.viewport();

    this.following = viewport ? isNearBottom(readScrollMetrics(viewport)) : true;

    if (this.touching && this.following && viewport) {
      this.hold(viewport);
    }
  }

  /** Moves the log to its end when the reader is at the end, unless a finger is on it. */
  public follow(): void {
    const viewport = this.viewport();

    if (!viewport || !this.following) {
      return;
    }

    if (this.touching) {
      this.hold(viewport);

      return;
    }

    viewport.scrollTo({top: viewport.scrollHeight});
  }

  public onScroll(): void {
    const viewport = this.viewport();

    if (!viewport) {
      return;
    }

    this.following = this.held
      ? viewport.scrollTop >= this.heldEndTop - NEAR_BOTTOM_PX
      : isNearBottom(readScrollMetrics(viewport));
  }

  public touchStart(): void {
    this.touching = true;
  }

  public touchEnd(): void {
    this.touching = false;

    if (!this.held) {
      return;
    }

    this.held = false;

    this.follow();
  }

  private hold(viewport: HTMLElement): void {
    if (this.held) {
      return;
    }

    this.held = true;
    this.heldEndTop = viewport.scrollHeight - viewport.clientHeight;
  }
}
