const round = (value) => (value === null ? null : Math.round(value * 100) / 100);

/** The `p`-th percentile (0 < p ≤ 100) of `values` by the nearest-rank method, or null when there are none. */
export const percentile = (values, p) => {
  if (values.length === 0) {
    return null;
  }

  const sorted = [...values].sort((a, b) => a - b);

  return sorted[Math.max(Math.ceil((p / 100) * sorted.length), 1) - 1];
};

/** Durations in milliseconds as the JSON line prints them: count, p50, p95 and max, rounded to 0.01 ms. */
export const summarize = (values) => ({
  count: values.length,
  p50: round(percentile(values, 50)),
  p95: round(percentile(values, 95)),
  max: round(percentile(values, 100)),
});

/** The clock of a real run: `performance.now()` is the clock `transport.js` stamps received messages with. */
export const REAL_CLOCK = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Calls `send(index)` `rate` times a second for `seconds` seconds, message `index` at `start + index * 1000 / rate`.
 * The load is open: a slot that has already passed is sent at once, so a late timer delays messages but never drops
 * them, and a slow answer does not slow the sender. `lateMs` is the largest delay behind a slot.
 */
export const runAtRate = async ({rate, seconds, clock, send}) => {
  const total = Math.round(rate * seconds);
  const interval = 1000 / rate;
  const start = clock.now();
  let lateMs = 0;

  for (let index = 0; index < total; index += 1) {
    const due = start + index * interval;
    const wait = due - clock.now();

    if (wait > 0) {
      await clock.sleep(wait);
    }

    lateMs = Math.max(lateMs, clock.now() - due);
    send(index);
  }

  return {sent: total, lateMs: round(lateMs)};
};
