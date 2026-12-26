import type {ReactiveController, ReactiveControllerHost} from 'lit';
import {type ScrollbarOptions, attachScrollbar} from './attach-scrollbar.js';

/**
 * Gives a scroller inside a component's own shadow root (such as a table's viewport) the shared drawn bar. The
 * component owns the viewport element, so `viewport()` is read after every update and the bar follows it when the
 * template replaces the element. The viewport is an element you own; see {@link attachScrollbar} for what it needs.
 */
export class ScrollbarController implements ReactiveController {
  private current: HTMLElement | null = null;
  private detach: (() => void) | null = null;

  constructor(
    host: ReactiveControllerHost,
    private readonly viewport: () => HTMLElement | null | undefined,
    private readonly options: ScrollbarOptions = {},
  ) {
    host.addController(this);
  }

  public hostConnected(): void {
    this.sync();
  }

  public hostUpdated(): void {
    this.sync();
  }

  public hostDisconnected(): void {
    this.release();
  }

  private sync(): void {
    const next = this.viewport() ?? null;

    if (next === this.current) {
      return;
    }

    this.release();

    if (next) {
      this.current = next;
      this.detach = attachScrollbar(next, this.options);
    }
  }

  private release(): void {
    this.detach?.();

    this.detach = null;
    this.current = null;
  }
}
