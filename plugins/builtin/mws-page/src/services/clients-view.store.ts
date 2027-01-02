import {Injectable, type Signal, inject, signal} from '@angular/core';
import type {PluginStorage} from '@mndw/sdk';
import {PLUGIN_STORAGE} from '../tokens';

export const SHOW_OFFLINE_KEY = 'mws-clients-show-offline';

/** Whether the Clients tab lists the clients that are not online. It is on until a person turns it off. */
@Injectable()
export class ClientsViewStore {
  private readonly storage = inject<PluginStorage>(PLUGIN_STORAGE);
  private readonly showOfflineSignal = signal(true);
  private readonly readSignal = signal(false);
  private loadPromise: Promise<void> | null = null;
  private moved = false;
  private writeChain: Promise<void> = Promise.resolve();

  public readonly showOffline: Signal<boolean> = this.showOfflineSignal.asReadonly();
  /** False until the saved choice is read, or known to be unreadable; what the tab draws waits for it. */
  public readonly ready: Signal<boolean> = this.readSignal.asReadonly();

  public load(): Promise<void> {
    this.loadPromise ??= this.read();

    return this.loadPromise;
  }

  public setShowOffline(show: boolean): void {
    this.moved = true;

    this.showOfflineSignal.set(show);

    this.writeChain = this.writeChain
      .then(() => this.storage.set(SHOW_OFFLINE_KEY, String(show)))
      .catch(() => undefined);
  }

  private async read(): Promise<void> {
    try {
      const raw = await this.storage.get(SHOW_OFFLINE_KEY);

      // A choice made while the read was on its way is newer than what was saved.
      if (!this.moved) {
        this.showOfflineSignal.set(raw !== 'false');
      }
    } catch {
      // The choice stays on.
    }

    this.readSignal.set(true);
  }
}
