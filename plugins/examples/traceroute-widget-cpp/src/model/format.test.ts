import {describe, expect, it} from 'vitest';
import {formatSeconds, hopRows} from './format.js';
import type {Hop} from './trace.js';

describe('trace formatting', () => {
  it('hopRows', () => {
    const hops: Hop[] = [
      {ttl: 1, probes: [{address: '192.168.1.1', rttMs: 0.412}, {address: '192.168.1.1', rttMs: 0.301}]},
      {ttl: 2, probes: [{address: '10.20.0.1', rttMs: 1.2}, {timeout: true}]},
      {ttl: 3, probes: [{timeout: true}, {timeout: true}]},
      {
        ttl: 4,
        probes: [
          {address: '203.0.113.7', rttMs: 8.1},
          {address: '203.0.113.9', rttMs: 8.0},
        ],
      },
      {ttl: 5, probes: [{timeout: true}, {address: '162.158.84.8', rttMs: 14.993}]},
    ];

    expect(hops.map(hopRows)).toEqual([
      [{ttl: 1, address: '192.168.1.1', values: ['0.4', '0.3']}],
      [{ttl: 2, address: '10.20.0.1', values: ['1.2', '*']}],
      [{ttl: 3, address: null, values: []}],
      [
        {ttl: 4, address: '203.0.113.7', values: ['8.1']},
        {ttl: null, address: '203.0.113.9', values: ['8.0']},
      ],
      [{ttl: 5, address: '162.158.84.8', values: ['*', '15.0']}],
    ]);
  });

  it('formatSeconds', () => {
    expect(formatSeconds(6_200)).toBe('6.2');
    expect(formatSeconds(0)).toBe('0.0');
    expect(formatSeconds(59_960)).toBe('60.0');
  });
});
