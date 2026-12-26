import {describe, expect, it} from 'vitest';
import {applyDisconnect, applyLast, applyMessage, initialTraceState} from './trace-state.js';
import type {Hop, LastResult} from './trace.js';

const started = {type: 'started', host: 'example.com', maxHops: 30} as const;
const firstHop: Hop = {ttl: 1, probes: [{address: '192.168.1.1', rttMs: 0.4}]};
const secondHop: Hop = {ttl: 2, probes: [{timeout: true}]};

describe('trace state', () => {
  it('runs from started to done', () => {
    let state = applyMessage(initialTraceState(), started);

    state = applyMessage(state, {type: 'hop', ...firstHop});
    state = applyMessage(state, {type: 'hop', ...secondHop});
    state = applyMessage(state, {type: 'tick', elapsedMs: 2_000});
    state = applyMessage(state, {type: 'done', status: 'completed', hops: 2, durationMs: 6_200});

    expect(state).toMatchObject({
      phase: 'completed',
      host: 'example.com',
      hops: [firstHop, secondHop],
      elapsedMs: 2_000,
      durationMs: 6_200,
    });
  });

  it('clears the previous result on started', () => {
    let state = applyMessage(initialTraceState(), started);

    state = applyMessage(state, {type: 'hop', ...firstHop});
    state = applyMessage(state, {type: 'done', status: 'failed', hops: 1, durationMs: 100, message: 'failed'});
    state = applyMessage(state, {type: 'started', host: 'new.example', maxHops: 10});

    expect(state).toMatchObject({
      phase: 'running',
      host: 'new.example',
      hops: [],
      elapsedMs: 0,
      durationMs: null,
      message: null,
      errorCode: null,
    });
  });

  it('keeps the result when a start is refused', () => {
    let state = applyMessage(initialTraceState(), started);

    state = applyMessage(state, {type: 'hop', ...firstHop});
    state = applyMessage(state, {type: 'done', status: 'completed', hops: 1, durationMs: 100});
    state = applyMessage(state, {type: 'error', code: 'BUSY', message: 'busy'});

    expect(state.phase).toBe('refused');
    expect(state.errorCode).toBe('BUSY');
    expect(state.hops).toEqual([firstHop]);
    expect(state.message).toBeNull();
  });

  it('ignores an error during a run', () => {
    const state = applyMessage(initialTraceState(), started);

    expect(applyMessage(state, {type: 'error', code: 'BUSY', message: 'busy'})).toBe(state);
  });

  it('ignores hop and tick outside a run', () => {
    const state = initialTraceState();

    expect(applyMessage(state, {type: 'hop', ...firstHop})).toBe(state);
    expect(applyMessage(state, {type: 'tick', elapsedMs: 1_000})).toBe(state);
  });

  it('keeps the failure message', () => {
    const running = applyMessage(initialTraceState(), started);
    const failed = applyMessage(
      running,
      {
        type: 'done',
        status: 'failed',
        hops: 0,
        durationMs: 100,
        message: 'bad address',
      },
    );
    const stopped = applyMessage(running, {type: 'done', status: 'stopped', hops: 0, durationMs: 100, message: 'x'});

    expect(failed.message).toBe('bad address');
    expect(stopped.message).toBeNull();
  });

  it('shows the last result only when idle', () => {
    const last: LastResult = {
      host: 'example.com',
      status: 'completed',
      durationMs: 6_200,
      hops: [firstHop],
    };
    const idle = initialTraceState();
    const running = applyMessage(idle, started);

    expect(applyLast(idle, last)).toMatchObject({
      phase: 'completed',
      host: 'example.com',
      hops: [firstHop],
      durationMs: 6_200,
    });
    expect(applyLast(running, last)).toBe(running);
    expect(applyLast(idle, null)).toBe(idle);
  });

  it('marks a lost connection only during a run', () => {
    const running = applyMessage(initialTraceState(), started);

    expect(applyDisconnect(running).phase).toBe('disconnected');
  });

  it('marks a pending start disconnected', () => {
    const idle = initialTraceState();
    const running = applyMessage(idle, started);
    const completed = applyMessage(running, {type: 'done', status: 'completed', hops: 0, durationMs: 100});

    expect(applyDisconnect(idle, true).phase).toBe('disconnected');
    expect(applyDisconnect(completed)).toBe(completed);
  });
});
