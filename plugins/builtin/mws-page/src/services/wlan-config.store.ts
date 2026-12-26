import {DestroyRef, Injectable, type Signal, inject, signal} from '@angular/core';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {type PluginRciManager, RciResponseHelper} from '@mndw/sdk';
import {parseMwsWlanNetworks, parseRadiusSegments} from '../api/mws-wlan-config';
import type {WlanSecurity} from '../domain/mws/node-alerts';
import {PLUGIN_TIMERS, RCI_MANAGER} from '../tokens';

/** How often the Wi-Fi networks are read again while the page is open. */
export const WLAN_CONFIG_REFRESH_INTERVAL_MS = 5 * 60_000;
/** How long the last good networks stay in use while the re-reads fail (three refresh intervals). */
export const WLAN_CONFIG_STALE_LIMIT_MS = 15 * 60_000;
/** A failed read is tried once more after this long, without waiting for the next refresh. */
export const WLAN_CONFIG_RETRY_DELAY_MS = 30_000;

function isAnswerObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * `loading`: no answer yet. `ready`: `security` holds the parsed networks (after a failed re-read they are the last
 * good ones, for up to `WLAN_CONFIG_STALE_LIMIT_MS`). `unknown`: no good read for that long, or never one, so
 * `security` is `null` and the Wi-Fi security alerts are not computed.
 */
export type WlanConfigState = 'idle' | 'loading' | 'ready' | 'unknown';

/**
 * The controller's Wi-Fi networks, as far as the alert rules need them. It reads `show sc mws wlan` and
 * `show sc interface` in one batch, which carry the Wi-Fi password, the FT key and the RADIUS secret in clear text.
 * Both answers go straight into the key-free parsers; the raw answers are never stored, logged or put into an error.
 */
@Injectable()
export class WlanConfigStore {
  private readonly rci = inject<PluginRciManager>(RCI_MANAGER);
  private readonly timers = inject(PLUGIN_TIMERS);
  private readonly destroyRef = inject(DestroyRef);
  private readonly securitySignal = signal<WlanSecurity | null>(null);
  private readonly stateSignal = signal<WlanConfigState>('idle');
  private started = false;
  private destroyed = false;
  private inFlight = false;
  private rerun = false;
  private lastSuccessAt: number | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retried = false;
  private abortController: AbortController | null = null;

  public readonly security: Signal<WlanSecurity | null> = this.securitySignal.asReadonly();
  public readonly state: Signal<WlanConfigState> = this.stateSignal.asReadonly();

  public constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;

      this.abortController?.abort();
      this.clearRetry();
    });
  }

  /** Loads now and then every five minutes. Calling it again does nothing. */
  public start(): void {
    if (this.started) {
      return;
    }

    this.started = true;

    const ticker = this.timers.createTicker();

    this.destroyRef.onDestroy(() => ticker.destroy());
    ticker.tick$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.refresh());
    ticker.start(WLAN_CONFIG_REFRESH_INTERVAL_MS);
    this.refresh();
  }

  /** Reads the networks again, for example after an extender's settings were saved. */
  public refresh(): void {
    if (!this.started || this.destroyed) {
      return;
    }

    if (this.inFlight) {
      // The read in flight may have started before the change that asked for this one.
      this.rerun = true;

      return;
    }

    void this.load();
  }

  /** For the mock store: sets what the networks read would have produced. */
  protected publish(security: WlanSecurity): void {
    this.securitySignal.set(security);
    this.stateSignal.set('ready');
  }

  private async load(): Promise<void> {
    this.inFlight = true;
    this.rerun = false;

    if (this.stateSignal() === 'idle') {
      this.stateSignal.set('loading');
    }

    const controller = new AbortController();

    this.abortController = controller;

    try {
      const security = await this.read(controller.signal);

      if (!this.destroyed) {
        this.securitySignal.set(security);
        this.stateSignal.set('ready');

        this.lastSuccessAt = Date.now();
        this.retried = false;

        this.clearRetry();
      }
    } catch {
      // The reason is dropped on purpose: it must never carry a part of the answer.
      if (!this.destroyed) {
        this.failRead();
      }
    } finally {
      this.inFlight = false;
      this.abortController = null;
    }

    if (this.rerun && !this.destroyed) {
      this.refresh();
    }
  }

  /** The last good networks stay in use for a while: they change rarely, and a false "no alerts" is the worse error. */
  private failRead(): void {
    const keep = this.lastSuccessAt !== null && Date.now() - this.lastSuccessAt < WLAN_CONFIG_STALE_LIMIT_MS;

    if (!keep) {
      this.securitySignal.set(null);
      this.stateSignal.set('unknown');
    }

    if (!this.retried) {
      this.retried = true;

      this.clearRetry();

      this.retryTimer = setTimeout(
        () => {
          this.retryTimer = null;

          this.refresh();
        },
        WLAN_CONFIG_RETRY_DELAY_MS,
      );
    }
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);

      this.retryTimer = null;
    }
  }

  private async read(abortSignal: AbortSignal): Promise<WlanSecurity> {
    const answers = await this.rci.query(
      [
        {path: 'show.sc.mws.wlan'},
        {path: 'show.sc.interface'},
      ],
      {signal: abortSignal},
    );

    if (!Array.isArray(answers) || answers.length < 2) {
      throw new Error('Wi-Fi networks: unexpected answer');
    }

    const [wlan, interfaces] = answers as unknown[];

    if (
      !isAnswerObject(wlan)
      || !isAnswerObject(interfaces)
      || RciResponseHelper.hasErrors(wlan)
      || RciResponseHelper.hasErrors(interfaces)
    ) {
      throw new Error('Wi-Fi networks: the device refused the read');
    }

    return {
      networks: parseMwsWlanNetworks(wlan),
      radiusSegments: parseRadiusSegments(interfaces),
    };
  }
}
