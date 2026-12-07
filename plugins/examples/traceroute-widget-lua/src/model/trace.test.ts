import {describe, expect, it} from 'vitest';
import {parseLastResult, parseServerMessage} from './trace.js';

describe('trace wire model', () => {
  it('parses every server message', () => {
    const messages = [
      {type: 'started', host: 'example.com', maxHops: 30},
      {type: 'started', host: 'example.com', maxHops: 100},
      {type: 'hop', ttl: 2, probes: [{address: '10.20.0.1', rttMs: 1.2}, {timeout: true}]},
      {type: 'tick', elapsedMs: 1_000},
      {type: 'done', status: 'completed', hops: 4, durationMs: 6_200},
      {type: 'error', code: 'BUSY', message: 'busy'},
    ];

    expect(messages.map(parseServerMessage)).toEqual(messages);
  });

  it('ignores unknown and malformed messages', () => {
    const messages: unknown[] = [
      {type: 'progress'},
      {type: 'hop', ttl: '1', probes: []},
      {type: 'done', status: 'paused', hops: 1, durationMs: 1},
      {type: 'error', code: 'OTHER', message: 'unknown'},
      {type: 'hop', ttl: 1, probes: [{address: 1}]},
      null,
      'x',
    ];

    expect(messages.map(parseServerMessage)).toEqual(messages.map(() => null));
  });

  it('reads last from the state payload', () => {
    const last = {
      host: 'example.com',
      status: 'completed',
      durationMs: 6_200,
      hops: [{ttl: 1, probes: [{address: '192.168.1.1', rttMs: 0.4}]}],
    };

    expect(parseLastResult({
      uptimeSeconds: 123,
      activeRuns: 1,
      totalRuns: 4,
      rssKb: 1_840,
      last,
    })).toEqual(last);
    expect(parseLastResult({last: null})).toBeNull();
    expect(parseLastResult({})).toBeNull();
    expect(parseLastResult({last: {host: 'example.com'}})).toBeNull();
  });
});
