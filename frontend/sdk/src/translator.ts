export interface DurationFormatOptions {
  /** `long` spells the units out ("27 minutes, 52 seconds"); `short` abbreviates them ("27m 52s"). */
  style: 'long' | 'short';
  /** Keeps only the first N non-zero units ("1d 3h" instead of "1d 3h 15m"), for narrow table cells. */
  maxUnits?: number;
}

export interface Translator {
  t(key: string, values?: Record<string, unknown>): string;
  formatNumber(value: number, options?: Intl.NumberFormatOptions): string;
  formatDate(value: Date, options?: Intl.DateTimeFormatOptions): string;
  /**
   * Whole days, hours, minutes and seconds in the host language, without the zero parts. The fraction of a second is
   * dropped; negative and non-finite input shows zero.
   */
  formatDuration(seconds: number, options: DurationFormatOptions): string;
  /** A byte count scaled in decimal steps ("1.5 kB"): one decimal below 10, none above. */
  formatBytes(bytes: number): string;
  /**
   * A bit rate (bits per second, not bytes) scaled in decimal steps: "500 b/s", "1.5 Kb/s", "2.0 Mb/s" in English,
   * "1,5 кбит/с" in Russian. One decimal above 1 Kb/s; the scale ends at Gb/s.
   */
  formatSpeed(bitsPerSecond: number): string;
  readonly locale: string;
  /** Reserved forward-compatibility field; RTL is out of scope and value is always 'ltr'. */
  readonly direction: 'ltr';
}
