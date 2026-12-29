/** How long a written value is shown over a `show sc` read that may still hold the old one. */
export const WRITE_MEMORY_MS = 120_000;

interface Entry {
  readonly value: unknown;
  readonly at: number;
}

/**
 * The values this page wrote, per client and field. `show sc` can answer with the old rows for about a minute after
 * a write, so a read lays the written value over the stale one until the read agrees or the time is up. It lives in
 * memory for one page; a reload loses it.
 */
export class ClientsWriteMemory {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number, private readonly ttlMs: number = WRITE_MEMORY_MS) {}

  public remember(mac: string, field: string, value: unknown): void {
    this.entries.set(this.key(mac, field), {value, at: this.now()});
  }

  /**
   * The value to show for a field: the remembered one while it is fresh and the read still differs from it,
   * otherwise the read one. A read that agrees, or an entry that is too old, drops the entry.
   */
  public resolve<T>(mac: string, field: string, read: T, same: (left: T, right: T) => boolean = Object.is): T {
    const key = this.key(mac, field);
    const entry = this.entries.get(key);

    if (entry === undefined) {
      return read;
    }

    if (this.now() - entry.at >= this.ttlMs || same(entry.value as T, read)) {
      this.entries.delete(key);

      return read;
    }

    return entry.value as T;
  }

  /** Drops what was remembered of a field: the last write to it may have reached the device or not. */
  public forget(mac: string, field: string): void {
    this.entries.delete(this.key(mac, field));
  }

  public clear(): void {
    this.entries.clear();
  }

  private key(mac: string, field: string): string {
    return `${mac}\u0000${field}`;
  }
}
