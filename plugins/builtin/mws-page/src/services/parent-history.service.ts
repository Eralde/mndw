import {DestroyRef, Injectable, type Signal, inject, signal} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {type ParentHistory, fetchParentHistory} from '../api/parent-history-api';
import {MWSD_BACKEND, PLUGIN_TIMERS} from '../tokens';

/** How often the history is read while somebody needs it: the drawer, or the table's hints. */
export const PARENT_HISTORY_POLL_INTERVAL_MS = 60_000;
/**
 * How long after the drawer's node changed the history is read again. `mwsd` reads the controller a couple of seconds
 * after an event of the mesh and up to about 20 seconds later again, while a node that has just come back has no parent
 * yet, so a read right after the change may be older than the change.
 */
export const PARENT_HISTORY_FOLLOW_UPS_MS: readonly number[] = [5_000, 25_000];
/** How long the last good history stays in use while the reads fail (three poll intervals). */
export const PARENT_HISTORY_STALE_LIMIT_MS = 3 * PARENT_HISTORY_POLL_INTERVAL_MS;

/** Who needs the history: an open drawer wants a fresh read at once; the table only wants the minute poll. */
export type ParentHistoryConsumer = 'drawer' | 'table';

/**
 * `idle`: nobody asked yet. `loading`: the first read is in flight. `ready`: `history` is set (its own `state` may
 * still be `starting` or `unavailable`). `extra-features-off`: there is no `mwsd`, so there is no history and nothing
 * is recorded. `error`: the last read failed; `history` is still the last good one for a short while.
 */
export type ParentHistoryStatus = 'idle' | 'loading' | 'ready' | 'extra-features-off' | 'error';

/**
 * Reads `GET history` from `mwsd` while somebody holds a lease from `watch`, every minute and only while the page is
 * visible. With no lease, or with the page hidden, it makes no request. Whoever needs the data computes with
 * `history()`; the parent hints come from `computeParentHints`.
 */
@Injectable()
export class ParentHistoryService {
  private readonly backend = inject(MWSD_BACKEND);
  private readonly timers = inject(PLUGIN_TIMERS);
  private readonly destroyRef = inject(DestroyRef);
  private readonly historySignal = signal<ParentHistory | null>(null);
  private readonly statusSignal = signal<ParentHistoryStatus>('idle');
  private readonly ticker = this.timers.createTicker();
  private readonly leases = new Set<symbol>();
  private destroyed = false;
  private ticking = false;
  private abortController: AbortController | null = null;
  private lastSuccessAt: number | null = null;
  private followUps: ReturnType<typeof setTimeout>[] = [];

  public readonly history: Signal<ParentHistory | null> = this.historySignal.asReadonly();
  public readonly status: Signal<ParentHistoryStatus> = this.statusSignal.asReadonly();

  public constructor() {
    const onVisibility = (): void => this.syncTicker(true);

    this.ticker.tick$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.refresh());
    document.addEventListener('visibilitychange', onVisibility);
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;

      this.leases.clear();
      this.clearFollowUps();
      document.removeEventListener('visibilitychange', onVisibility);
      this.abortController?.abort();
      this.ticker.destroy();
    });
  }

  /**
   * Starts (or keeps) the polling for `consumer` and returns the function that ends this lease; it is safe to call
   * more than once. The first lease reads at once, and so does every drawer lease. The polling stops with the last
   * lease.
   */
  public watch(consumer: ParentHistoryConsumer): () => void {
    if (this.destroyed) {
      return () => undefined;
    }

    const lease = Symbol(consumer);
    const first = this.leases.size === 0;

    this.leases.add(lease);

    if (this.backend === null) {
      this.historySignal.set(null);
      this.statusSignal.set('extra-features-off');
    } else {
      this.syncTicker(first || consumer === 'drawer');
    }

    return () => {
      if (this.leases.delete(lease) && this.leases.size === 0) {
        this.stop();
      }
    };
  }

  /** Reads the history now, unless a read is already in flight. For the drawer's Retry. */
  public refresh(): void {
    if (this.destroyed || this.backend === null || this.leases.size === 0 || this.abortController !== null) {
      return;
    }

    void this.load();
  }

  /**
   * The state of the drawer's node changed on the page (it went offline or came back, its parent or its connection
   * state changed): reads now and again after each of `PARENT_HISTORY_FOLLOW_UPS_MS`. A new change starts the waits
   * anew. It is not a faster poll, and it does nothing while nobody needs the history or the page is hidden.
   */
  public nodeChanged(): void {
    if (this.destroyed || this.backend === null || this.leases.size === 0 || document.hidden) {
      return;
    }

    this.refresh();

    this.clearFollowUps();

    // `refresh` looks again at the lease and the backend, so a follow-up after the drawer closed reads nothing.
    this.followUps = PARENT_HISTORY_FOLLOW_UPS_MS.map((delay) => {
      return setTimeout(
        () => {
          if (!document.hidden) {
            this.refresh();
          }
        },
        delay,
      );
    });
  }

  /**
   * Only a new change or the end of the service clears the waits. `stop` must not: a drawer that closes and opens again
   * within the waits still needs the later read.
   */
  private clearFollowUps(): void {
    for (const timer of this.followUps) {
      clearTimeout(timer);
    }

    this.followUps = [];
  }

  private syncTicker(readNow: boolean): void {
    if (this.backend === null || this.leases.size === 0 || document.hidden) {
      this.ticker.stop();

      this.ticking = false;

      return;
    }

    if (!this.ticking) {
      this.ticker.start(PARENT_HISTORY_POLL_INTERVAL_MS);

      this.ticking = true;
    }

    if (readNow) {
      this.refresh();
    }
  }

  private stop(): void {
    this.ticker.stop();

    this.ticking = false;

    if (this.abortController !== null) {
      this.abortController.abort();

      this.abortController = null;

      if (this.statusSignal() === 'loading') {
        this.statusSignal.set('idle');
      }
    }
  }

  private async load(): Promise<void> {
    const controller = new AbortController();

    this.abortController = controller;

    if (this.statusSignal() === 'idle') {
      this.statusSignal.set('loading');
    }

    const result = await fetchParentHistory(this.backend, {signal: controller.signal});

    if (this.destroyed || this.abortController !== controller) {
      return;
    }

    this.abortController = null;

    if (result.kind === 'loaded') {
      this.historySignal.set(result.history);
      this.statusSignal.set('ready');

      this.lastSuccessAt = Date.now();
    } else if (result.kind === 'extra-features-off') {
      this.historySignal.set(null);
      this.statusSignal.set('extra-features-off');

      this.lastSuccessAt = null;
    } else {
      this.statusSignal.set('error');

      if (this.lastSuccessAt === null || Date.now() - this.lastSuccessAt >= PARENT_HISTORY_STALE_LIMIT_MS) {
        this.historySignal.set(null);
      }
    }
  }
}
