// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {dispatchNativeCommit} from './native-events.js';

describe('native value events', () => {
  it('input bubbles and is composed; change bubbles and is not composed', () => {
    const host = document.createElement('div');
    const seen: Event[] = [];

    host.addEventListener('input', (event) => seen.push(event));
    host.addEventListener('change', (event) => seen.push(event));
    dispatchNativeCommit(host);

    expect(seen.map((event) => [event.type, event.bubbles, event.composed])).toEqual([
      ['input', true, true],
      ['change', true, false],
    ]);
    expect(seen.every((event) => !(event instanceof CustomEvent))).toBe(true);
  });
});
