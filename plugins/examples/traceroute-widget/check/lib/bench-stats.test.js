import {describe, expect, it} from 'vitest';

import {percentile, runAtRate, summarize} from './bench-stats.js';

// A clock that moves only when the code under test sleeps; `overshoot` makes the sleep with that index late.
const fakeClock = (overshoot = {}) => {
  let now = 0;
  let sleeps = 0;

  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms + (overshoot[sleeps] ?? 0);
      sleeps += 1;
    },
  };
};

describe('percentile', () => {
  it('takes the nearest rank of the sorted values', () => {
    const values = [5, 1, 4, 2, 3, 10, 9, 8, 7, 6];

    expect(percentile(values, 50)).toBe(5);
    expect(percentile(values, 95)).toBe(10);
    expect(percentile(values, 100)).toBe(10);
    expect(percentile([7], 50)).toBe(7);

    // Twenty values tell p95 (the 19th) from the max (the 20th).
    const twenty = [20, 1, 19, 2, 18, 3, 17, 4, 16, 5, 15, 6, 14, 7, 13, 8, 12, 9, 11, 10];

    expect(percentile(twenty, 95)).toBe(19);
    expect(summarize(twenty)).toEqual({count: 20, p50: 10, p95: 19, max: 20});
    expect(percentile([], 50)).toBeNull();
  });

  it('summarizes durations rounded to 0.01 ms', () => {
    expect(summarize([1.234, 2.345, 3.456])).toEqual({count: 3, p50: 2.35, p95: 3.46, max: 3.46});
    expect(summarize([])).toEqual({count: 0, p50: null, p95: null, max: null});
  });
});

describe('runAtRate', () => {
  it('sends rate × seconds messages, each at its own slot', async () => {
    const clock = fakeClock();
    const sentAt = [];

    const result = await runAtRate({rate: 4, seconds: 2, clock, send: () => sentAt.push(clock.now())});

    expect(sentAt).toEqual([0, 250, 500, 750, 1000, 1250, 1500, 1750]);
    expect(result).toEqual({sent: 8, lateMs: 0});
  });

  it('sends the slots a late timer missed at once instead of dropping them', async () => {
    const clock = fakeClock({0: 600});
    const sentAt = [];

    const result = await runAtRate({rate: 4, seconds: 1, clock, send: () => sentAt.push(clock.now())});

    expect(sentAt).toEqual([0, 850, 850, 850]);
    expect(result).toEqual({sent: 4, lateMs: 600});
  });
});
