import {describe, expect, it} from 'vitest';
import {compareVersions} from './version-compare.js';

describe('compareVersions', () => {
  it.each(
    [
      ['1.0.0', '1.0.1', 'newer'],
      ['1.9.0', '1.10.0', 'newer'],
      ['2.0.0', '1.9.9', 'older'],
      ['1.2', '1.2.0', 'same'],
      ['v1.2.3', '1.2.3', 'same'],
      ['1.0.0', '1.0.0-beta.1', 'unknown'],
      ['nightly', '1.0.0', 'unknown'],
      ['1.0.0', '99999999999999999999', 'unknown'],
    ] as const,
  )('%s → %s is %s', (from, to, expected) => {
    expect(compareVersions(from, to)).toBe(expected);
  });
});
