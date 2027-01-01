import type {ClientsSnapshot, RememberedLink} from '@mndw/sdk';
import type {ClientLinksClient} from './client-links-client.js';

/** How often `mndwd` is asked while someone watches: its own read of the device list runs every 5 minutes. */
export const CLIENT_LINKS_INTERVAL_MS = 5 * 60_000;
/** After a read that failed the next one comes sooner: a computer that just woke up has no network for a moment. */
export const CLIENT_LINKS_RETRY_MS = 30_000;
/** A read that takes longer is given up, so that the next one can start. */
export const CLIENT_LINKS_TIMEOUT_MS = 10_000;

export interface ClientLinksMemoryDeps {
  readonly client: ClientLinksClient;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  /** The login session a read belongs to. */
  readonly getSessionSignal: () => AbortSignal;
  /** The state or the entries changed; the client list is not read again for it. */
  readonly onChange: () => void;
}

const NO_ENTRIES: ReadonlyMap<string, RememberedLink> = new Map();

/**
 * What `mndwd` remembers about how clients were connected, kept beside the client list and never read with it: the
 * list is read every few seconds, this only every 5 minutes while a plugin watches the clients, and again when the
 * tab comes back. A read that fails or is slow changes nothing in the client list; it only leaves the state at
 * `unavailable`, and the next read then comes after 30 seconds, not 5 minutes.
 */
export class ClientLinksMemory {
  private readonly client: ClientLinksClient;
  private readonly document: ClientLinksMemoryDeps['document'];
  private readonly getSessionSignal: ClientLinksMemoryDeps['getSessionSignal'];
  private readonly onChange: ClientLinksMemoryDeps['onChange'];
  private readonly visibilityListener = (): void => this.onVisibilityChange();

  private watchers = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  /** Bumped by everything that makes an answer still on its way out of date: a new session, a deletion. */
  private epoch = 0;
  private listening = false;
  private currentState: ClientsSnapshot['memory'] = 'unavailable';
  private currentEntries: ReadonlyMap<string, RememberedLink> = NO_ENTRIES;

  constructor(deps: ClientLinksMemoryDeps) {
    this.client = deps.client;
    this.document = deps.document ?? (typeof document === 'undefined' ? undefined : document);
    this.getSessionSignal = deps.getSessionSignal;
    this.onChange = deps.onChange;
  }

  public get state(): ClientsSnapshot['memory'] {
    return this.currentState;
  }

  public get entries(): ReadonlyMap<string, RememberedLink> {
    return this.currentEntries;
  }

  /** A watcher of the client list starts; the returned function ends it. The first one reads at once. */
  public hold(): () => void {
    this.watchers += 1;

    if (this.watchers === 1) {
      this.listen();
      this.startReading();
    }

    let released = false;

    return () => {
      if (released) {
        return;
      }

      released = true;
      this.watchers -= 1;

      if (this.watchers === 0) {
        this.stopReading();
      }
    };
  }

  /** A new login session: what was read for the old one is gone, and a watcher that stays reads again. */
  public reset(): void {
    this.epoch += 1;
    this.inFlight = null;
    this.currentState = 'unavailable';
    this.currentEntries = NO_ENTRIES;

    this.clearTimer();

    if (this.watchers > 0 && !this.getSessionSignal().aborted) {
      this.startReading();
    }
  }

  /**
   * Deletes what `mndwd` remembers. The entries are gone from here at once; a read on its way is dropped, because it
   * may still carry them. Rejects when the device could not delete.
   */
  public async forget(): Promise<void> {
    try {
      await this.client.forget();
    } catch (error) {
      // The deletion may have gone half way; what `mndwd` holds now is not what was read last.
      if (this.watchers > 0) {
        this.startReading();
      }

      throw error;
    }

    this.epoch += 1;
    this.inFlight = null;

    if (this.currentState === 'on' && this.currentEntries.size > 0) {
      this.currentEntries = NO_ENTRIES;

      this.onChange();
    }

    if (this.watchers > 0) {
      this.startReading();
    }
  }

  private startReading(): void {
    this.read();
    this.scheduleNext();
  }

  private stopReading(): void {
    this.clearTimer();

    if (this.listening) {
      this.document?.removeEventListener('visibilitychange', this.visibilityListener);

      this.listening = false;
    }
  }

  private listen(): void {
    if (!this.listening) {
      this.document?.addEventListener('visibilitychange', this.visibilityListener);

      this.listening = true;
    }
  }

  private isVisible(): boolean {
    return this.document?.visibilityState !== 'hidden';
  }

  private onVisibilityChange(): void {
    if (this.watchers === 0) {
      return;
    }

    if (!this.isVisible()) {
      this.clearTimer();

      return;
    }

    this.startReading();
  }

  private scheduleNext(delay = CLIENT_LINKS_INTERVAL_MS): void {
    this.clearTimer();

    if (this.watchers === 0 || !this.isVisible()) {
      return;
    }

    this.timer = setTimeout(() => this.onTimer(), delay);
  }

  private onTimer(): void {
    this.timer = null;

    this.startReading();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);

      this.timer = null;
    }
  }

  private read(): void {
    const session = this.getSessionSignal();

    if (this.inFlight !== null || session.aborted) {
      return;
    }

    const epoch = this.epoch;
    const request = new AbortController();
    const giveUp = setTimeout(() => request.abort(), CLIENT_LINKS_TIMEOUT_MS);
    const onSessionEnd = (): void => request.abort();

    session.addEventListener('abort', onSessionEnd, {once: true});

    const finish = (): void => {
      clearTimeout(giveUp);
      session.removeEventListener('abort', onSessionEnd);

      if (this.inFlight === pending) {
        this.inFlight = null;
      }
    };
    const pending: Promise<void> = this.client.read(request.signal)
      .then(
        (reading) => {
          if (epoch === this.epoch) {
            this.settle(reading.state, reading.entries);
            this.scheduleNext();
          }
        },
        () => {
          if (epoch === this.epoch && !session.aborted) {
            this.settle('unavailable', NO_ENTRIES);
            this.scheduleNext(CLIENT_LINKS_RETRY_MS);
          }
        },
      )
      .finally(finish);

    this.inFlight = pending;
  }

  private settle(state: ClientsSnapshot['memory'], entries: ReadonlyMap<string, RememberedLink>): void {
    this.currentState = state;
    this.currentEntries = entries;

    this.onChange();
  }
}
