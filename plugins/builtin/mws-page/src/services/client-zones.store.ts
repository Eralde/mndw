import {DestroyRef, Injectable, type Signal, inject, signal} from '@angular/core';
import {type PluginRciManager, RciResponseHelper} from '@mndw/sdk';
import {parseControllerCid, parseZoneEntries} from '../api/client-wifi-limits';
import {RCI_MANAGER} from '../tokens';

/** Client MAC (lowercase) to the cids of the nodes the client may use. Only clients with entries are in it. */
export type ClientZoneMap = ReadonlyMap<string, readonly string[]>;

export interface ClientZones {
  entries: ClientZoneMap;
  /** The controller's own cid, to name it in the entries. Null when `show identification` did not answer. */
  controllerCid: string | null;
}

const NO_ZONES: ClientZones = {entries: new Map(), controllerCid: null};

function hasErrors(value: unknown): boolean {
  if (Array.isArray(value)) {
    return RciResponseHelper.hasErrors(value as Record<string, unknown>[]);
  }

  return typeof value === 'object' && value !== null && RciResponseHelper.hasErrors(value as Record<string, unknown>);
}

/**
 * Which clients are limited to chosen nodes, for the marks in the Clients table. It reads `show sc mws zone` (and
 * `show identification`, for the controller's cid) when `refresh()` is called (the tab opens, a client is saved) and
 * never on a timer. A failed zone read leaves the map empty: the table then shows no marks and no error.
 */
@Injectable()
export class ClientZonesStore {
  private readonly rci = inject<PluginRciManager>(RCI_MANAGER);
  private readonly destroyRef = inject(DestroyRef);
  private readonly zonesSignal = signal<ClientZones>(NO_ZONES);
  private destroyed = false;
  private inFlight = false;
  private rerun = false;
  private abortController: AbortController | null = null;

  public readonly zones: Signal<ClientZones> = this.zonesSignal.asReadonly();

  public constructor() {
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;

      this.abortController?.abort();
    });
  }

  /** Reads the zone entries again. A call during a read queues one more read: the first may predate the change. */
  public refresh(): void {
    if (this.destroyed) {
      return;
    }

    if (this.inFlight) {
      this.rerun = true;

      return;
    }

    void this.load();
  }

  /**
   * Shows what a write just stored for one client, without waiting for the device: its saved configuration can
   * still hold the old entries for about a minute after a write, so a read right then would undo the mark.
   */
  public remember(mac: string, cids: readonly string[]): void {
    const entries = new Map(this.zonesSignal().entries);
    const key = mac.toLowerCase();

    if (cids.length === 0) {
      entries.delete(key);
    } else {
      entries.set(key, [...cids]);
    }

    this.zonesSignal.set({...this.zonesSignal(), entries});
  }

  /** For the mock store: sets what the read would have produced. */
  protected publish(zones: ClientZones): void {
    this.zonesSignal.set(zones);
  }

  private async load(): Promise<void> {
    this.inFlight = true;
    this.rerun = false;

    const controller = new AbortController();

    this.abortController = controller;

    try {
      const zones = await this.read(controller.signal);

      if (!this.destroyed) {
        this.zonesSignal.set(zones);
      }
    } catch {
      if (!this.destroyed) {
        this.zonesSignal.set(NO_ZONES);
      }
    } finally {
      this.inFlight = false;
      this.abortController = null;
    }

    if (this.rerun && !this.destroyed) {
      this.refresh();
    }
  }

  private async read(abortSignal: AbortSignal): Promise<ClientZones> {
    const answers = await this.rci.query(
      [
        {path: 'show.sc.mws.zone'},
        {path: 'show.identification'},
      ],
      {signal: abortSignal},
    );
    const answer: unknown = Array.isArray(answers) ? answers[0] : undefined;

    if (answer === undefined || hasErrors(answer)) {
      throw new Error('client zones: the device refused the read');
    }

    const zones = new Map<string, string[]>();

    for (const {mac, cid} of parseZoneEntries(answer)) {
      const cids = zones.get(mac);

      if (cids === undefined) {
        zones.set(mac, [cid]);
      } else if (!cids.includes(cid)) {
        cids.push(cid);
      }
    }

    return {entries: zones, controllerCid: this.controllerCidOf(Array.isArray(answers) ? answers[1] : undefined)};
  }

  /** A missing controller cid only costs the controller's name in the tooltip; the marks stay. */
  private controllerCidOf(answer: unknown): string | null {
    if (answer === undefined || hasErrors(answer)) {
      return null;
    }

    try {
      return parseControllerCid(answer);
    } catch {
      return null;
    }
  }
}
